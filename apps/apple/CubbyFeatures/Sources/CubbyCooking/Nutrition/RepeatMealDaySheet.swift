import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// Repeats a meal, a day or last week as plans. `MealRepeat` holds the dates each one sends.
struct RepeatMealDaySheet: View {
    let model: NutritionDiaryModel
    let focusedMeal: NutritionMeal?
    let onRepeatFoods: ([DiaryLogDraft], DiaryMealSlot, String) -> Void

    @Environment(\.dismiss) private var dismiss

    @State private var sourceDay: String
    @State private var targetDay: String
    private struct SourceRequest: Equatable {
        let day: String
        let retry: Int
    }

    private struct SourcePreview {
        let meals: [EntityRow]
        let nutrition: Result<MealNutritionOut, any Error>
    }

    @State private var previewRetry = 0
    @State private var loadedSource: (request: SourceRequest, result: Result<SourcePreview, any Error>)?

    private var sourceRequest: SourceRequest { .init(day: sourceDay, retry: previewRetry) }

    private var sourceResult: Result<SourcePreview, any Error>? {
        guard loadedSource?.request == sourceRequest else { return nil }
        return loadedSource?.result
    }

    private var sourcePreview: SourcePreview? { try? sourceResult?.get() }
    private var sourceMeals: [EntityRow] { sourcePreview?.meals ?? [] }

    private var sourceError: (any Error)? {
        if case .failure(let error) = sourceResult { return error }
        if case .failure(let error) = sourcePreview?.nutrition { return error }
        return nil
    }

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

    private var lastWeek: MealRepeat? {
        DiaryWeekMath.weekStart(for: model.day).flatMap { MealRepeat.lastWeek(onto: $0) }
    }

    private func dayLabel(_ day: String) -> String { DatePresentation.format(day: day, as: .monthDay) ?? day }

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

                if let sourceError {
                    Section {
                        Text(sourceError.userMessage).foregroundStyle(CubbyTokens.destructive)
                        Button("Retry source day lookup") { previewRetry += 1 }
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
                            Task { await copy(.meal(id: meal.id, onto: targetDay)) }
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
                                CubbyButton(
                                    "Same day last week", role: sourceDay == lastWeek ? .primary : .quiet
                                ) {
                                    sourceDay = lastWeek
                                }
                            }
                        }
                        DatePicker("Source day", selection: sourceDateBinding, displayedComponents: .date)
                            .environment(\.timeZone, HouseholdDay.timeZone)
                    }

                    Section {
                        if sourceResult == nil {
                            LoadingIndicator(label: "Checking meals on that day")
                        } else if sourcePreview?.meals.isEmpty == true {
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
                                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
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
                                            Task { await copy(.meal(id: row.id, onto: targetDay)) }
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
                            let request = sourceRequest
                            let destination = targetDay
                            Task {
                                guard request == sourceRequest, !sourceMeals.isEmpty,
                                    request.day != destination
                                else { return }
                                await copy(.day(request.day, onto: destination))
                            }
                        }
                        .disabled(sourceMeals.isEmpty || sourceDay == targetDay || isCopying)
                    }

                    if let command = lastWeek, case .lastWeek(let from, let to, let target) = command {
                        Section {
                            CubbyButton("Repeat last week", icon: .copy, role: .secondary, fullWidth: true) {
                                Task { await copy(command) }
                            }
                            .disabled(isCopying)
                        } footer: {
                            Text(
                                "Copies \(dayLabel(from)) to \(dayLabel(to)) onto the week of \(dayLabel(target))."
                            )
                        }
                    }
                }
            }
            .navigationTitle(focusedMeal == nil ? "Repeat meal, day or week" : "Repeat meal")
            #if os(iOS)
                .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { dismiss() }
                }
            }
            .task(id: sourceRequest) { await loadSourcePreview(sourceRequest) }
        }
    }

    /// Direct foods on a source meal for the person being viewed (everyone in Both).
    private func drafts(forMealID mealID: String) -> [DiaryLogDraft] {
        guard let sourceNutrition = try? sourcePreview?.nutrition.get() else { return [] }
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

    private func loadSourcePreview(_ request: SourceRequest) async {
        do {
            async let nutrition = loadSourceNutrition(on: request.day)
            let meals = focusedMeal == nil ? try await model.previewMeals(on: request.day) : []
            let preview = await SourcePreview(meals: meals, nutrition: nutrition)
            guard !Task.isCancelled, request == sourceRequest else { return }
            loadedSource = (request, .success(preview))
        } catch {
            guard !Task.isCancelled, request == sourceRequest else { return }
            loadedSource = (request, .failure(error))
        }
    }

    private func loadSourceNutrition(on day: String) async -> Result<MealNutritionOut, any Error> {
        do {
            return .success(try await model.client.mealNutrition(on: day))
        } catch {
            return .failure(error)
        }
    }

    /// Closes once something was copied. Otherwise the chosen dates stay for another try.
    private func copy(_ command: MealRepeat) async {
        guard !isCopying else { return }
        errorMessage = nil
        isCopying = true
        defer { isCopying = false }
        do {
            let copied = try await model.repeatMeals(command)
            if copied == 0 {
                errorMessage = command.feedback(copied: copied)
            } else {
                dismiss()
            }
        } catch {
            errorMessage = error.userMessage
        }
    }
}
