import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

package struct DailyNutritionView: View {
    private enum PresentedSheet: Identifiable {
        case quickLog(
            mode: QuickLogFoodSheet.Mode, slot: DiaryMealSlot, mealID: String?,
            editing: QuickLogFoodSheet.EditingContext?)
        case barcode(slot: DiaryMealSlot, mealID: String?)
        case photoVoice(mode: PhotoVoiceEstimateSheet.Mode, slot: DiaryMealSlot, mealID: String?)
        case sharedPortions(slot: DiaryMealSlot, mealID: String?, mealRecipeID: String?)
        case repeatSheet(focusedMeal: NutritionMeal?)
        case targets

        var id: String {
            switch self {
            case .quickLog(let mode, let slot, let mealID, let editing):
                return "quickLog:\(mode):\(slot.rawValue):\(mealID ?? ""):\(editing?.id.uuidString ?? "")"
            case .barcode(let slot, let mealID):
                return "barcode:\(slot.rawValue):\(mealID ?? "")"
            case .photoVoice(let mode, let slot, let mealID):
                return "photoVoice:\(mode):\(slot.rawValue):\(mealID ?? "")"
            case .sharedPortions(let slot, let mealID, let mealRecipeID):
                return "portions:\(slot.rawValue):\(mealID ?? ""):\(mealRecipeID ?? "")"
            case .repeatSheet(let meal):
                return "repeat:\(meal?.id ?? "day")"
            case .targets:
                return "targets"
            }
        }
    }

    @Environment(AppModel.self) private var appModel
    @State private var selectedDay: String
    @State private var diary: NutritionDiaryModel?
    @State private var choosingDate = false
    @State private var activeSheet: PresentedSheet?
    @State private var pendingDeleteFood: MealNutritionFood?
    @State private var actionError: String?

    package init(day: String) {
        // Reached via `.navigationDestination(for: Route.self)` (`Route.nutrition(day)`):
        // each distinct `day` is a separate path entry, never reused in place for another `day`.
        _selectedDay = State(initialValue: day)  // state-init-ok
    }

    private var defaultSlot: DiaryMealSlot {
        DiaryMealSlot.defaultForCurrentTime()
    }

    package var body: some View {
        Group {
            if let diary {
                diaryContent(diary)
            } else {
                LoadingIndicator.screen(label: "Loading nutrition diary")
            }
        }
        .navigationTitle("Diary")
        .navigationSubtitle(subtitleText)
        #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
        #endif
        .toolbar { dayControls }
        .safeAreaInset(edge: .top, spacing: 0) { dateControls }
        .task(id: selectedDay) {
            if let existing = diary {
                await existing.load(day: selectedDay)
            } else {
                let model = NutritionDiaryModel(
                    day: selectedDay,
                    client: appModel.client,
                    onMealMutation: { [appModel] in
                        appModel.recordEntityMutation(keys: [.meal])
                    }
                )
                diary = model
                await model.load(day: selectedDay)
            }
        }
        .task(id: diary?.summary?.nextTransitionAt) {
            guard let delay = diary?.summary?.timeUntilNextTransition() else { return }
            do { try await Task.sleep(for: .seconds(max(1, delay + 0.5))) } catch { return }
            await diary?.load()
        }
        .task(id: appModel.entityMutationRevision) {
            guard appModel.entityMutationRevision > 0, appModel.entityMutationKeys.contains(.meal)
            else { return }
            await diary?.load()
        }
        .sheet(item: $activeSheet) { sheet in
            if let diary {
                sheetContent(sheet, diary: diary)
                    .restorePresentationColorScheme()
            }
        }
        .alert(
            "Remove food entry?",
            isPresented: Binding(
                get: { pendingDeleteFood != nil },
                set: { if !$0 { pendingDeleteFood = nil } }
            ),
            presenting: pendingDeleteFood
        ) { food in
            Button("Remove", role: .destructive) {
                Task { await confirmDelete(food) }
            }
            Button("Cancel", role: .cancel) {
                pendingDeleteFood = nil
            }
        } message: { food in
            Text("Remove \(food.name) (\(food.amountDescription)) from this meal?")
        }
    }

    @ViewBuilder private func diaryContent(_ diary: NutritionDiaryModel) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.lg) {
                if let banner = diary.bannerMessage {
                    HStack(spacing: CubbyTokens.Space.sm) {
                        Image(.success).foregroundStyle(CubbyTokens.positive)
                        Text(banner)
                            .font(.subheadline)
                            .foregroundStyle(CubbyTokens.foreground)
                        Spacer()
                        Button {
                            diary.clearBanner()
                        } label: {
                            Image(.close)
                                .font(.caption)
                                .foregroundStyle(CubbyTokens.graphiteSecondary)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Dismiss notice")
                    }
                    .padding(CubbyTokens.Space.md)
                    .sunroomSurface(.sheet)
                }

                if let actionError {
                    InlineLoadFailure(message: actionError, isRetrying: false) {
                        self.actionError = nil
                    }
                }

                if let refreshError = diary.refreshError {
                    InlineLoadFailure(message: refreshError, isRetrying: diary.isLoading) {
                        await diary.load()
                    }
                }

                switch diary.state {
                case .loading:
                    LoadingIndicator(label: "Loading nutrition diary")
                        .frame(maxWidth: .infinity, minHeight: 200)
                case .failed(let message):
                    InlineLoadFailure(message: message, isRetrying: diary.isLoading) {
                        await diary.load()
                    }
                case .loaded:
                    DiaryBudgetHeaderView(
                        model: diary,
                        onEditTargets: { activeSheet = .targets },
                        onOpenSharedPortions: {
                            activeSheet = .sharedPortions(slot: .dinner, mealID: nil, mealRecipeID: nil)
                        }
                    )

                    DiaryQuickCaptureBar(
                        hasLeftovers: !diary.openPreparations.isEmpty,
                        onLogFood: {
                            activeSheet = .quickLog(
                                mode: .search, slot: defaultSlot, mealID: nil, editing: nil)
                        },
                        onBarcode: {
                            activeSheet = .barcode(slot: defaultSlot, mealID: nil)
                        },
                        onQuickMacros: {
                            activeSheet = .quickLog(
                                mode: .quickMacros, slot: defaultSlot, mealID: nil, editing: nil)
                        },
                        onPhotoEstimate: {
                            activeSheet = .photoVoice(mode: .photo, slot: defaultSlot, mealID: nil)
                        },
                        onVoiceEstimate: {
                            activeSheet = .photoVoice(mode: .voice, slot: defaultSlot, mealID: nil)
                        },
                        onLeftovers: {
                            activeSheet = .sharedPortions(slot: defaultSlot, mealID: nil, mealRecipeID: nil)
                        },
                        onRepeatDay: {
                            activeSheet = .repeatSheet(focusedMeal: nil)
                        }
                    )

                    DiaryMealListView(
                        model: diary,
                        onLogInSlot: { slot, mealID in
                            activeSheet = .quickLog(mode: .search, slot: slot, mealID: mealID, editing: nil)
                        },
                        onEditFood: { food, personID in
                            let slot = food.meal.map(DiaryMealSlot.from(meal:)) ?? defaultSlot
                            activeSheet = .quickLog(
                                mode: .search, slot: slot, mealID: food.meal?.id,
                                editing: .init(food: food, personID: personID))
                        },
                        onLogAgainForOtherPerson: { food, currentPersonID in
                            Task { await duplicateFoodForOtherPerson(food, from: currentPersonID) }
                        },
                        onAdjustSharedPortions: { slot, mealID, mealRecipeID in
                            activeSheet = .sharedPortions(
                                slot: slot, mealID: mealID, mealRecipeID: mealRecipeID)
                        },
                        onRepeatMeal: { meal in
                            activeSheet = .repeatSheet(focusedMeal: meal)
                        },
                        onDeleteFood: { food in
                            pendingDeleteFood = food
                        }
                    )
                }
            }
            .padding(CubbyTokens.Space.md)
            .frame(maxWidth: CubbyTokens.readingWidth, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
        .background(CubbyTokens.canvas)
        .refreshControl { await diary.load(forceHistory: true) }
        .accessibilityIdentifier("nutrition.day")
    }

    @ViewBuilder private func sheetContent(_ sheet: PresentedSheet, diary: NutritionDiaryModel) -> some View {
        switch sheet {
        case .quickLog(let mode, let slot, let mealID, let editing):
            QuickLogFoodSheet(
                model: diary,
                initialMode: mode,
                initialSlot: slot,
                initialMealID: mealID,
                editing: editing,
                onOpenBarcode: {
                    activeSheet = .barcode(slot: slot, mealID: mealID)
                },
                onOpenPhoto: {
                    activeSheet = .photoVoice(mode: .photo, slot: slot, mealID: mealID)
                },
                onOpenVoice: {
                    activeSheet = .photoVoice(mode: .voice, slot: slot, mealID: mealID)
                },
                onOpenRecipePortions: { recipeSlot, resolvedMealID, mealRecipeID in
                    activeSheet = .sharedPortions(
                        slot: recipeSlot, mealID: resolvedMealID, mealRecipeID: mealRecipeID)
                }
            )
        case .barcode(let slot, let mealID):
            BarcodeFoodLogSheet(model: diary, initialSlot: slot, initialMealID: mealID)
        case .photoVoice(let mode, let slot, let mealID):
            PhotoVoiceEstimateSheet(
                model: diary, initialMode: mode, initialSlot: slot, initialMealID: mealID)
        case .sharedPortions(let slot, let mealID, let mealRecipeID):
            SharedPortionAndLeftoversSheet(
                model: diary, initialSlot: slot, initialMealID: mealID,
                preselectedMealRecipeID: mealRecipeID)
        case .repeatSheet(let focusedMeal):
            RepeatMealDaySheet(model: diary, focusedMeal: focusedMeal)
        case .targets:
            NavigationStack {
                NutritionTrendView(initialMemberId: diary.activePersonID).toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("Done") { activeSheet = nil } }
                }
            }.onDisappear {
                Task { await diary.load() }
            }
        }
    }

    // MARK: - Inline Quick Actions

    private func confirmDelete(_ food: MealNutritionFood) async {
        defer { pendingDeleteFood = nil }
        guard let diary, let mealID = food.meal?.id else { return }
        let entryID: String?
        switch food {
        case .product(let p): entryID = p.id
        case .ingredient(let i): entryID = i.id
        case .manual(let m): entryID = m.id
        case .recipe, .unrecognized: entryID = nil
        }
        guard let entryID else { return }
        do {
            try await diary.removeFood(mealID: mealID, entryID: entryID)
            actionError = nil
        } catch {
            actionError = error.userMessage
        }
    }

    private func duplicateFoodForOtherPerson(_ food: MealNutritionFood, from personID: String) async {
        guard let diary,
            let other = diary.people.first(where: { $0.id != personID }),
            let mealID = food.meal?.id
        else { return }
        let slot = food.meal.map(DiaryMealSlot.from(meal:)) ?? defaultSlot
        let amount = food.amount.map { ($0.value, $0.unit) }
        do {
            switch food {
            case .product(let p):
                try await diary.saveFoodEntries(
                    slot: slot, existingMealID: mealID, sourceKind: "product",
                    productID: p.productId.rawValue,
                    assignments: [(other.id, amount ?? (1, "serving"), 1.0)],
                    isEstimate: p.isEstimate)
            case .ingredient(let i):
                try await diary.saveFoodEntries(
                    slot: slot, existingMealID: mealID, sourceKind: "ingredient",
                    ingredientID: i.ingredientId,
                    assignments: [(other.id, amount ?? (1, "serving"), 1.0)],
                    isEstimate: i.isEstimate)
            case .manual(let m):
                try await diary.saveFoodEntries(
                    slot: slot, existingMealID: mealID, sourceKind: "manual",
                    manualName: m.name, manualNutrients: m.nutrients,
                    assignments: [(other.id, amount, 1.0)],
                    isEstimate: m.isEstimate)
            case .recipe, .unrecognized:
                return
            }
            actionError = nil
        } catch {
            actionError = error.userMessage
        }
    }

    // MARK: - Toolbar & Date Helpers

    /// Previous and next day (⌘← and ⌘→), Today, calendar picker, and Quick Log (⌘N).
    private var dateControls: some View {
        HStack {
            Button("Previous day", systemImage: CubbyIcon.chevronLeft.systemName) { moveDay(by: -1) }
                .keyboardShortcut(.leftArrow, modifiers: .command)
            Spacer(minLength: 0)
            Button {
                choosingDate = true
            } label: {
                Text(displayDate).font(.headline).multilineTextAlignment(.center)
            }.accessibilityHint("Choose date")
                .popover(isPresented: $choosingDate) {
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                        DatePicker("Date", selection: selectedDate, displayedComponents: .date)
                            .datePickerStyle(.graphical)
                            .labelsHidden()
                            .environment(\.timeZone, HouseholdDay.timeZone)
                        Button("Today") {
                            selectedDay = HouseholdDay.string(for: .now)
                            choosingDate = false
                        }
                        .disabled(isToday)
                    }
                    .padding(CubbyTokens.Space.md)
                    .frame(minWidth: 300)
                    .presentationCompactAdaptation(.popover)
                    .restorePresentationColorScheme()
                }
            Spacer(minLength: 0)
            Button("Next day", systemImage: CubbyIcon.chevronRight.systemName) { moveDay(by: 1) }
                .keyboardShortcut(.rightArrow, modifiers: .command)
        }
        .buttonStyle(.borderless)
        .labelStyle(.iconOnly)
        .controlSize(.large)
        .padding(.horizontal, CubbyTokens.Space.md)
        .frame(minHeight: CubbyTokens.hitTarget)
        .background(.bar)
    }

    @ToolbarContentBuilder private var dayControls: some ToolbarContent {
        ToolbarItemGroup(placement: .primaryAction) {
            Button("Log food", systemImage: CubbyIcon.add.systemName) {
                activeSheet = .quickLog(mode: .search, slot: defaultSlot, mealID: nil, editing: nil)
            }
            .keyboardShortcut("n", modifiers: .command)
        }
    }

    private var displayDate: String {
        DatePresentation.format(day: selectedDay, as: .weekdayLongMonthDay) ?? selectedDay
    }

    private var subtitleText: String {
        if HouseholdDay.isFuture(selectedDay) { return "Planned diary" }
        if isToday { return "Today's diary" }
        return "Nutrition diary"
    }

    private var selectedDate: Binding<Date> {
        Binding(
            get: { HouseholdDay.date(from: selectedDay) ?? .now },
            set: { selectedDay = HouseholdDay.string(for: $0) })
    }

    private var isToday: Bool {
        selectedDay == HouseholdDay.string(for: .now)
    }

    private func moveDay(by value: Int) {
        guard let moved = NutritionFormat.shiftDay(selectedDay, by: value) else { return }
        selectedDay = moved
    }
}
