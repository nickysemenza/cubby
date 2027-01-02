import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

package struct DailyNutritionView: View {
    private enum PresentedSheet: Identifiable {
        case quickLog(
            mode: QuickLogFoodSheet.Mode, slot: DiaryMealSlot, mealID: String?,
            editing: QuickLogFoodSheet.EditingContext?, focusSearch: Bool = false)
        case barcode(slot: DiaryMealSlot, mealID: String?)
        case photoVoice(mode: PhotoVoiceEstimateSheet.Mode, slot: DiaryMealSlot, mealID: String?)
        case sharedPortions(slot: DiaryMealSlot, mealID: String?, mealRecipeID: String?)
        case repeatSheet(focusedMeal: NutritionMeal?)
        case moveCopy(
            mode: DiaryMoveCopySheet.Mode, entries: [DiaryEntrySelection], drafts: [DiaryLogDraft],
            slot: DiaryMealSlot?)
        case dayReview
        case targets
        case insights
        case foodSource(DiaryEntrySelection)
        case review(DiaryEntryReviewSheet.Mode, [DiaryEntrySelection])

        var id: String {
            switch self {
            case .quickLog(let mode, let slot, let mealID, let editing, _):
                return "quickLog:\(mode):\(slot.rawValue):\(mealID ?? ""):\(editing?.id.uuidString ?? "")"
            case .barcode(let slot, let mealID):
                return "barcode:\(slot.rawValue):\(mealID ?? "")"
            case .photoVoice(let mode, let slot, let mealID):
                return "photoVoice:\(mode):\(slot.rawValue):\(mealID ?? "")"
            case .sharedPortions(let slot, let mealID, let mealRecipeID):
                return "portions:\(slot.rawValue):\(mealID ?? ""):\(mealRecipeID ?? "")"
            case .repeatSheet(let meal):
                return "repeat:\(meal?.id ?? "day")"
            case .moveCopy(let mode, let entries, let drafts, _):
                return
                    "moveCopy:\(mode):\(entries.map(\.id).joined(separator: ",")):\(drafts.map(\.id).joined(separator: ","))"
            case .dayReview:
                return "dayReview"
            case .targets:
                return "targets"
            case .insights:
                return "insights"
            case .review(let mode, let entries):
                return "review:\(mode):\(entries.map(\.id).joined(separator: ","))"
            case .foodSource(let entry):
                return "foodSource:\(entry.id)"
            }
        }
    }

    @Environment(AppModel.self) private var appModel
    @State private var selectedDay: String
    @State private var diary: NutritionDiaryModel?
    @State private var choosingDate = false
    @State private var activeSheet: PresentedSheet?
    @State private var pendingDelete: [DiaryEntrySelection] = []
    @State private var selection: Set<String>?
    @State private var actionError: String?

    package init(day: String) {
        // Reached via `.navigationDestination(for: Route.self)` (`Route.nutrition(day)`):
        // each distinct `day` is a separate path entry, never reused in place for another `day`.
        _selectedDay = State(initialValue: day)  // state-init-ok
    }

    private var defaultSlot: DiaryMealSlot {
        DiaryMealSlot.defaultForCurrentTime()
    }

    private var isShowingSelectedDay: Bool {
        diary?.day == selectedDay && diary?.summary != nil
    }

    private var canChangeDay: Bool {
        activeSheet == nil && pendingDelete.isEmpty && diary?.isMutating != true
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
        .onChange(of: selectedDay) { _, _ in
            selection = nil
            pendingDelete = []
        }
        .onChange(of: diary?.scope) { _, _ in
            selection = nil
            pendingDelete = []
        }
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
        .reloadsForEntityChanges(of: [.meal]) {
            await diary?.load()
        }
        .sheet(item: $activeSheet) { sheet in
            if let diary {
                sheetContent(sheet, diary: diary)
                    .restorePresentationColorScheme()
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) { bottomBar }
        .confirmationDialog(
            pendingDelete.count == 1 ? "Remove this entry?" : "Remove \(pendingDelete.count) entries?",
            isPresented: Binding(
                get: { !pendingDelete.isEmpty },
                set: { if !$0 { pendingDelete = [] } }
            ),
            titleVisibility: .visible
        ) {
            Button(pendingDelete.count == 1 ? "Remove" : "Remove \(pendingDelete.count)", role: .destructive)
            {
                let entries = pendingDelete
                Task { await confirmDelete(entries) }
            }
            Button("Cancel", role: .cancel) { pendingDelete = [] }
        } message: {
            if pendingDelete.count == 1, let entry = pendingDelete.first {
                Text("\(entry.food.name) (\(entry.food.amountDescription)) leaves this meal.")
            } else {
                Text("The selected foods and portions leave their meals.")
            }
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
                                .frame(minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Dismiss notice")
                    }
                    .padding(CubbyTokens.Space.md)
                    .sunroomSurface(.sheet)
                }

                if let actionError {
                    ActionFailureNotice(
                        title: "Diary action failed",
                        diagnostic: .from(message: actionError))
                    Button {
                        self.actionError = nil
                    } label: {
                        Text("Dismiss error")
                            .frame(minHeight: CubbyTokens.hitTarget, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }

                if diary.day == selectedDay {
                    RetainedLoadFailure(load: diary.summaryLoad) { await diary.load(day: selectedDay) }
                }
                if diary.day != selectedDay || (diary.summary == nil && diary.summaryLoad.failure == nil) {
                    LoadingIndicator(label: "Loading nutrition diary")
                        .frame(maxWidth: .infinity, minHeight: 200)
                } else if isShowingSelectedDay {
                    if let targetError = diary.targetError {
                        InlineLoadFailure(message: targetError, isRetrying: diary.summaryLoad.isLoading) {
                            await diary.load(day: selectedDay)
                        }
                    }

                    if diary.canReviewDay, let reviewed = diary.selectedWeekDay, reviewed.isReviewedIncomplete
                    {
                        DiaryDayReviewBanner(summary: reviewed) { activeSheet = .dayReview }
                    }

                    DiaryBudgetStrip(
                        model: diary,
                        onEditTargets: { activeSheet = .targets },
                        onOpenDetails: { activeSheet = .insights }
                    )

                    if selection == nil {
                        DiaryQuickCaptureBar(
                            openBatches: diary.openPreparations.count,
                            onQuickMacros: {
                                activeSheet = .quickLog(
                                    mode: .quickMacros, slot: defaultSlot, mealID: nil, editing: nil)
                            },
                            onLeftovers: {
                                activeSheet = .sharedPortions(
                                    slot: defaultSlot, mealID: nil, mealRecipeID: nil)
                            },
                            onRepeatDay: {
                                activeSheet = .repeatSheet(focusedMeal: nil)
                            }
                        )
                    }

                    DiaryMealListView(model: diary, actions: rowActions, selection: $selection)
                }
            }
            .padding(CubbyTokens.Space.md)
            .frame(maxWidth: CubbyTokens.readingWidth, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
        .background(CubbyTokens.canvas)
        .refreshControl { await diary.load(day: selectedDay, forceHistory: true) }
        .accessibilityIdentifier("nutrition.day")
    }

    @ViewBuilder private func sheetContent(_ sheet: PresentedSheet, diary: NutritionDiaryModel) -> some View {
        switch sheet {
        case .quickLog(let mode, let slot, let mealID, let editing, let focusSearch):
            QuickLogFoodSheet(
                model: diary,
                initialMode: mode,
                initialSlot: slot,
                initialMealID: mealID,
                editing: editing,
                focusSearch: focusSearch,
                onOpenBarcode: {
                    activeSheet = .barcode(slot: slot, mealID: mealID)
                },
                onOpenPhoto: {
                    activeSheet = .photoVoice(mode: .photo, slot: slot, mealID: mealID)
                },
                onOpenVoice: {
                    activeSheet = .photoVoice(mode: .voice, slot: slot, mealID: mealID)
                },
                onOpenCombination: { combination, comboSlot in
                    activeSheet = .moveCopy(
                        mode: .repeatFoods(title: "Repeat combination"), entries: [],
                        drafts: combination.drafts, slot: comboSlot)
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
            RepeatMealDaySheet(
                model: diary, focusedMeal: focusedMeal,
                onRepeatFoods: { drafts, slot, destination in
                    activeSheet = .moveCopy(
                        mode: .repeatFoods(title: "Repeat foods", day: destination), entries: [],
                        drafts: drafts, slot: slot)
                })
        case .moveCopy(let mode, let entries, let drafts, let slot):
            DiaryMoveCopySheet(model: diary, mode: mode, entries: entries, drafts: drafts, initialSlot: slot)
        case .dayReview:
            DiaryDayReviewSheet(model: diary)
        case .targets:
            NavigationStack {
                NutritionTrendView(initialMemberId: diary.activePersonID).toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("Done") { activeSheet = nil } }
                }
            }.onDisappear {
                Task { await diary.load() }
            }
        case .insights:
            NutritionInsightsView(
                diary: diary,
                onSelectDay: { day in
                    selectedDay = day
                    activeSheet = nil
                },
                onEditTargets: { activeSheet = .targets })
        case .review(let mode, let entries):
            DiaryEntryReviewSheet(model: diary, mode: mode, entries: entries)
        case .foodSource(let entry):
            NavigationStack {
                FoodSourceView(entry: entry, client: diary.client)
                    .toolbar {
                        if case .manual = entry.food {
                            ToolbarItem(placement: .primaryAction) {
                                Button("Link food") { activeSheet = .review(.relink, [entry]) }
                            }
                        }
                        ToolbarItem(placement: .cancellationAction) {
                            Button("Done") { activeSheet = nil }
                        }
                    }
                    .navigationDestination(for: Route.self) { RouteDestinationView(route: $0) }
            }
        }
    }

    // MARK: - Inline Quick Actions

    private var rowActions: DiaryRowActions {
        DiaryRowActions(
            onLogInSlot: { slot, mealID in
                activeSheet = .quickLog(mode: .search, slot: slot, mealID: mealID, editing: nil)
            },
            onEditFood: { food, personID in
                if case .manual(let manual) = food, manual.usda == nil,
                    manual.amount.map({ ["g", "ml"].contains($0.unit) }) ?? true
                {
                    activeSheet = .review(.edit, [DiaryEntrySelection(food: food, personID: personID)])
                    return
                }
                let slot = food.meal.map(DiaryMealSlot.from(meal:)) ?? defaultSlot
                activeSheet = .quickLog(
                    mode: .search, slot: slot, mealID: food.meal?.id,
                    editing: .init(food: food, personID: personID))
            },
            onLogAgainForOtherPerson: { food, currentPersonID in
                Task { await duplicateFoodForOtherPerson(food, from: currentPersonID) }
            },
            onAdjustSharedPortions: { slot, mealID, mealRecipeID in
                activeSheet = .sharedPortions(slot: slot, mealID: mealID, mealRecipeID: mealRecipeID)
            },
            onRepeatMeal: { meal in
                activeSheet = .repeatSheet(focusedMeal: meal)
            },
            onMoveOrCopy: { entries, mode in
                activeSheet = .moveCopy(mode: mode, entries: entries, drafts: [], slot: nil)
            },
            onDeleteFood: { food, personID in
                pendingDelete = [DiaryEntrySelection(food: food, personID: personID)]
            },
            onShowSources: { activeSheet = .foodSource($0) }
        )
    }

    /// Diary lines currently selected, in on-screen order.
    private var selectedEntries: [DiaryEntrySelection] {
        guard let diary, isShowingSelectedDay, let selection, !selection.isEmpty else { return [] }
        return diary.mealCards.flatMap { card in
            DiaryFoodGroup.groups(card.entries).flatMap(\.entries)
        }.filter { selection.contains($0.id) }
    }

    @ViewBuilder private var bottomBar: some View {
        if isShowingSelectedDay {
            if selection != nil {
                let entries = selectedEntries
                DiarySelectionBar(
                    count: entries.count,
                    canRepeat: entries.allSatisfy { $0.food.foodEntryID != nil },
                    onMove: {
                        let current = selectedEntries
                        guard !current.isEmpty else { return }
                        activeSheet = .moveCopy(mode: .move, entries: current, drafts: [], slot: nil)
                    },
                    onCopy: {
                        let current = selectedEntries
                        guard !current.isEmpty, current.allSatisfy({ $0.food.foodEntryID != nil }) else {
                            return
                        }
                        activeSheet = .moveCopy(mode: .copy, entries: current, drafts: [], slot: nil)
                    },
                    canResolveDuplicates: (2...21).contains(entries.count)
                        && Set(entries.map(\.personID)).count == 1,
                    onResolveDuplicates: {
                        let current = selectedEntries
                        guard (2...21).contains(current.count), Set(current.map(\.personID)).count == 1
                        else { return }
                        selection = nil
                        activeSheet = .review(.resolveDuplicates, current)
                    },
                    onDelete: { pendingDelete = selectedEntries },
                    onDone: { selection = nil }
                )
            } else {
                DiaryCaptureBar(
                    onSearch: {
                        activeSheet = .quickLog(
                            mode: .search, slot: defaultSlot, mealID: nil, editing: nil, focusSearch: true)
                    },
                    onBarcode: { activeSheet = .barcode(slot: defaultSlot, mealID: nil) },
                    onPhoto: { activeSheet = .photoVoice(mode: .photo, slot: defaultSlot, mealID: nil) },
                    onVoice: { activeSheet = .photoVoice(mode: .voice, slot: defaultSlot, mealID: nil) }
                )
            }
        }
    }

    private func confirmDelete(_ entries: [DiaryEntrySelection]) async {
        defer { pendingDelete = [] }
        guard let diary, isShowingSelectedDay, !entries.isEmpty else { return }
        do {
            try await diary.removeEntries(entries)
            selection = nil
            actionError = nil
        } catch {
            actionError = error.userMessage
        }
    }

    private func duplicateFoodForOtherPerson(_ food: MealNutritionFood, from personID: String) async {
        guard let diary,
            let other = diary.people.first(where: { $0.id != personID }),
            let meal = food.meal,
            var draft = DiaryLogDraft(food: food, personID: other.id)
        else { return }
        let slot = DiaryMealSlot.from(meal: meal)
        if let subject = draft.source.historySubject {
            let request = FoodPortionHistoryRequest(subject: subject, personIDs: [other.id], slot: slot)
            draft.amount = await request.defaultAmount(for: other.id, using: diary)
        }
        let amount = draft.amount.map { (value: $0.value, unit: $0.unit) }
        do {
            try await diary.saveFoodDraft(
                draft, slot: slot, existingMealID: meal.id,
                assignments: [(other.id, amount, 1)])
            actionError = nil
        } catch {
            actionError = error.userMessage
        }
    }

    // MARK: - Toolbar & Date Helpers

    /// Date title with previous/next day (⌘← and ⌘→), a calendar popover, and the week strip
    /// (⌥⌘← and ⌥⌘→ change week).
    private var dateControls: some View {
        VStack(spacing: CubbyTokens.Space.xs) {
            HStack {
                Button {
                    moveDay(by: -1)
                } label: {
                    Label("Previous day", icon: .chevronLeft)
                        .labelStyle(.iconOnly)
                        .frame(minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget)
                        .contentShape(Rectangle())
                }
                .keyboardShortcut(.leftArrow, modifiers: .command)
                Spacer(minLength: 0)
                Button {
                    choosingDate = true
                } label: {
                    HStack(spacing: CubbyTokens.Space.xs) {
                        Text(displayDate).font(.headline).multilineTextAlignment(.center)
                        Image(.calendar)
                            .font(.caption)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                            .accessibilityHidden(true)
                    }
                    .frame(minHeight: CubbyTokens.hitTarget)
                    .contentShape(Rectangle())
                }
                .accessibilityHint("Choose date")
                .popover(isPresented: $choosingDate) {
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                        DatePicker("Date", selection: selectedDate, displayedComponents: .date)
                            .datePickerStyle(.graphical)
                            .labelsHidden()
                            .environment(\.timeZone, HouseholdDay.timeZone)
                        Button("Today") {
                            changeDay(to: HouseholdDay.string(for: .now))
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
                Button {
                    moveDay(by: 1)
                } label: {
                    Label("Next day", icon: .chevronRight)
                        .labelStyle(.iconOnly)
                        .frame(minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget)
                        .contentShape(Rectangle())
                }
                .keyboardShortcut(.rightArrow, modifiers: .command)
            }
            .buttonStyle(.borderless)
            .controlSize(.large)

            if let diary {
                DiaryWeekStrip(
                    model: diary,
                    selectedDay: selectedDay,
                    onSelect: { changeDay(to: $0) },
                    onShiftWeek: { moveDay(by: $0 * 7) }
                )
                if let failure = diary.weekError,
                    diary.weekStart == DiaryWeekMath.weekStart(for: selectedDay),
                    diary.weekPersonID == diary.activePersonID
                {
                    InlineLoadFailure(message: "Couldn’t load this week. " + failure) {
                        await diary.loadWeek(generation: diary.generation)
                    }
                }
            }
        }
        .disabled(!canChangeDay)
        .padding(.horizontal, CubbyTokens.Space.md)
        .padding(.bottom, CubbyTokens.Space.xs)
        .frame(maxWidth: CubbyTokens.readingWidth)
        .frame(maxWidth: .infinity)
        .background(.bar)
    }

    @ToolbarContentBuilder private var dayControls: some ToolbarContent {
        ToolbarItemGroup(placement: .primaryAction) {
            Button("Log food", systemImage: CubbyIcon.add.systemName) {
                activeSheet = .quickLog(
                    mode: .search, slot: defaultSlot, mealID: nil, editing: nil, focusSearch: true)
            }
            .keyboardShortcut("n", modifiers: .command)
            .disabled(!isShowingSelectedDay)
            Menu("More", systemImage: CubbyIcon.more.systemName) {
                Button("Review day…", systemImage: CubbyIcon.partial.systemName) {
                    activeSheet = .dayReview
                }
                .disabled(!isShowingSelectedDay || diary?.canReviewDay != true)
                Button(
                    selection == nil ? "Select entries" : "Done selecting",
                    systemImage: CubbyIcon.checkbox.systemName
                ) {
                    selection = selection == nil ? [] : nil
                }
                .keyboardShortcut("e", modifiers: [.command, .shift])
                .disabled(!isShowingSelectedDay)
                Button("Repeat meal, day or week…", systemImage: CubbyIcon.copy.systemName) {
                    activeSheet = .repeatSheet(focusedMeal: nil)
                }
                .disabled(!isShowingSelectedDay)
                Button("Today", systemImage: CubbyIcon.calendar.systemName) {
                    changeDay(to: HouseholdDay.string(for: .now))
                }
                .keyboardShortcut("t", modifiers: .command)
                .disabled(isToday || !canChangeDay)
                Divider()
                Button("Nutrition details", systemImage: CubbyIcon.breakdown.systemName) {
                    activeSheet = .insights
                }
                .disabled(!isShowingSelectedDay)
                Button("Trend and program", systemImage: CubbyIcon.trend.systemName) {
                    activeSheet = .targets
                }
            }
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
            set: { changeDay(to: HouseholdDay.string(for: $0)) })
    }

    private var isToday: Bool {
        selectedDay == HouseholdDay.string(for: .now)
    }

    private func moveDay(by value: Int) {
        guard let moved = NutritionFormat.shiftDay(selectedDay, by: value) else { return }
        changeDay(to: moved)
    }

    private func changeDay(to day: String) {
        guard canChangeDay else { return }
        selectedDay = day
    }
}
