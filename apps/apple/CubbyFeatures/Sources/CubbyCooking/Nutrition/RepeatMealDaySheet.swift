import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// Repeat Day or Repeat Meal onto the selected diary day (`meal.copyRange` and `meal.duplicate`).
struct RepeatMealDaySheet: View {
    let model: NutritionDiaryModel
    let focusedMeal: NutritionMeal?
    let onRepeatFoods: ([DiaryLogDraft], DiaryMealSlot, String) -> Void

    @Environment(\.dismiss) private var dismiss

    @State private var sourceDay: String
    @State private var targetDay: String
    @State private var sourceMeals: [EntityRow] = []
    @State private var sourceNutrition: MealNutritionOut?
    @State private var isLoadingPreview = false
    @State private var isCopying = false
    @State private var errorMessage: String?

    init(
        model: NutritionDiaryModel, focusedMeal: NutritionMeal? = nil,
        onRepeatFoods: @escaping ([DiaryLogDraft], DiaryMealSlot, String) -> Void = { _, _, _ in }
    ) {
        self.model = model
        self.focusedMeal = focusedMeal
        self.onRepeatFoods = onRepeatFoods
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
                        if !drafts(forMealID: meal.id).isEmpty {
                            CubbyButton(
                                "Choose foods and amounts…", icon: .checkbox, role: .quiet, fullWidth: true
                            ) {
                                chooseFoods(mealID: meal.id, slot: DiaryMealSlot.from(meal: meal))
                            }
                        }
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
                                    Menu {
                                        Button("Copy whole meal", systemImage: CubbyIcon.copy.systemName) {
                                            Task { await copyMealID(row.id) }
                                        }
                                        Button("Choose foods…", systemImage: CubbyIcon.checkbox.systemName) {
                                            chooseFoods(mealID: row.id, slot: slot)
                                        }
                                        .disabled(drafts(forMealID: row.id).isEmpty)
                                    } label: {
                                        Text("Repeat")
                                            .font(.subheadline.weight(.medium))
                                            .frame(minHeight: CubbyTokens.hitTarget)
                                    }
                                    .disabled(isCopying)
                                    .accessibilityLabel("Repeat \(row.title)")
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
                if focusedMeal == nil { await loadSourcePreview() }
                sourceNutrition = try? await model.client.mealNutrition(on: sourceDay)
            }
        }
    }

    /// Direct foods on a source meal for the person being viewed (everyone in Both).
    private func drafts(forMealID mealID: String) -> [DiaryLogDraft] {
        guard let sourceNutrition else { return [] }
        let personIDs: Set<String> =
            switch model.scope {
            case .person(let id): [id]
            case .both: Set(model.people.map(\.id))
            }
        return sourceNutrition.people
            .filter { personIDs.contains($0.id) }
            .flatMap { person in
                person.foods
                    .filter { $0.meal?.id == mealID && $0.diaryState != .skipped }
                    .compactMap { DiaryLogDraft(food: $0, personID: person.id) }
                    .map { draft in
                        DiaryLogDraft(
                            id: "\(draft.id)|\(person.id)", name: draft.name, source: draft.source,
                            personID: person.id, amount: draft.amount, isEstimate: draft.isEstimate,
                            fdcID: draft.fdcID, portionDescription: draft.portionDescription)
                    }
            }
    }

    private func chooseFoods(mealID: String, slot: DiaryMealSlot) {
        let picked = drafts(forMealID: mealID)
        guard !picked.isEmpty else { return }
        dismiss()
        onRepeatFoods(picked, slot == .unslotted ? DiaryMealSlot.defaultForCurrentTime() : slot, targetDay)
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
