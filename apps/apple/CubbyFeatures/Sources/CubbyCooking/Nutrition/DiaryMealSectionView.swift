import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// Secondary capture paths below the budget card. Search, Barcode, Photo, and Voice live in the
/// persistent bottom bar (`DiaryCaptureBar`); this row keeps Quick macros, Portions/Leftovers,
/// Repeat, and multi-select one tap away.
struct DiaryQuickCaptureBar: View {
    let hasLeftovers: Bool
    let onQuickMacros: () -> Void
    let onLeftovers: () -> Void
    let onRepeatDay: () -> Void
    let onSelect: () -> Void

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: CubbyTokens.Space.sm) {
                CubbyButton("Quick macros", icon: .calories, role: .secondary, action: onQuickMacros)
                    .accessibilityIdentifier("nutrition.action.quickMacros")
                CubbyButton(
                    hasLeftovers ? "Leftovers" : "Portions",
                    icon: .split, role: .secondary, action: onLeftovers
                )
                .accessibilityIdentifier("nutrition.action.leftovers")
                CubbyButton("Repeat", icon: .copy, role: .secondary, action: onRepeatDay)
                    .accessibilityIdentifier("nutrition.action.repeatDay")
                CubbyButton("Select", icon: .checkbox, role: .quiet, action: onSelect)
                    .accessibilityIdentifier("nutrition.action.select")
            }
            .padding(.vertical, 2)
        }
        .scrollClipDisabled()
    }
}

/// Persistent capture bar pinned above the home indicator: a search field that opens Log food
/// with the keyboard up, plus Barcode, Photo, and Voice.
struct DiaryCaptureBar: View {
    let onSearch: () -> Void
    let onBarcode: () -> Void
    let onPhoto: () -> Void
    let onVoice: () -> Void

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        HStack(spacing: CubbyTokens.Space.sm) {
            Button(action: onSearch) {
                HStack(spacing: CubbyTokens.Space.sm) {
                    Image(.search)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                        .accessibilityHidden(true)
                    Text("Search for a food")
                        .font(.body)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                        .lineLimit(1)
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, CubbyTokens.Space.md)
                .frame(maxWidth: .infinity, minHeight: CubbyTokens.hitTarget + 4)
                .background(CubbyTokens.well, in: Capsule())
                .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Search for a food")
            .accessibilityIdentifier("nutrition.action.log")
            .keyboardShortcut("f", modifiers: .command)

            if dynamicTypeSize.isAccessibilitySize {
                Menu {
                    Button("Scan barcode", systemImage: CubbyIcon.scanBarcode.systemName, action: onBarcode)
                    Button("Photo estimate", systemImage: CubbyIcon.camera.systemName, action: onPhoto)
                    Button("Voice estimate", systemImage: CubbyIcon.activity.systemName, action: onVoice)
                } label: {
                    captureGlyph(.more)
                }
                .accessibilityLabel("More ways to log")
            } else {
                captureButton(
                    .scanBarcode, label: "Scan barcode", id: "nutrition.action.barcode", action: onBarcode)
                captureButton(.camera, label: "Photo estimate", id: "nutrition.action.photo", action: onPhoto)
                captureButton(
                    .activity, label: "Voice estimate", id: "nutrition.action.voice", action: onVoice)
            }
        }
        .padding(.horizontal, CubbyTokens.Space.md)
        .padding(.vertical, CubbyTokens.Space.sm)
        .frame(maxWidth: CubbyTokens.readingWidth)
        .frame(maxWidth: .infinity)
        .background(.bar)
    }

    private func captureButton(
        _ icon: CubbyIcon, label: String, id: String, action: @escaping () -> Void
    ) -> some View {
        Button(action: action) { captureGlyph(icon) }
            .buttonStyle(.plain)
            .accessibilityLabel(label)
            .accessibilityIdentifier(id)
    }

    private func captureGlyph(_ icon: CubbyIcon) -> some View {
        Image(icon)
            .font(.body.weight(.medium))
            .foregroundStyle(CubbyTokens.foreground)
            .frame(width: CubbyTokens.hitTarget + 4, height: CubbyTokens.hitTarget + 4)
            .background(CubbyTokens.well, in: Circle())
            .contentShape(Circle())
    }
}

/// Bottom action bar while selecting diary lines.
struct DiarySelectionBar: View {
    let count: Int
    let canRepeat: Bool
    let onMove: () -> Void
    let onCopy: () -> Void
    let onDelete: () -> Void
    let onDone: () -> Void

    var body: some View {
        HStack(spacing: CubbyTokens.Space.sm) {
            Text(count == 1 ? "1 selected" : "\(count) selected")
                .font(.subheadline.weight(.medium).monospacedDigit())
                .foregroundStyle(CubbyTokens.foreground)
                .lineLimit(1)
                .layoutPriority(1)
            Spacer(minLength: CubbyTokens.Space.xs)
            CubbyButton("Move", icon: .transfer, role: .secondary, action: onMove)
                .disabled(count == 0)
            CubbyButton("Copy", icon: .copy, role: .secondary, action: onCopy)
                .disabled(count == 0 || !canRepeat)
            Button(role: .destructive, action: onDelete) {
                Image(.delete)
                    .frame(width: CubbyTokens.hitTarget, height: CubbyTokens.hitTarget)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .foregroundStyle(CubbyTokens.destructive)
            .disabled(count == 0)
            .accessibilityLabel("Remove selected")
            Button("Done", action: onDone)
                .font(.subheadline.weight(.semibold))
                .keyboardShortcut(.cancelAction)
        }
        .padding(.horizontal, CubbyTokens.Space.md)
        .padding(.vertical, CubbyTokens.Space.sm)
        .frame(maxWidth: CubbyTokens.readingWidth)
        .frame(maxWidth: .infinity)
        .background(.bar)
    }
}

/// Actions a diary line or meal can request from the screen that owns the sheets.
struct DiaryRowActions {
    let onLogInSlot: (DiaryMealSlot, String?) -> Void
    let onEditFood: (MealNutritionFood, String) -> Void
    let onLogAgainForOtherPerson: (MealNutritionFood, String) -> Void
    let onAdjustSharedPortions: (DiaryMealSlot, String?, String?) -> Void
    let onRepeatMeal: (NutritionMeal) -> Void
    let onMoveOrCopy: ([DiaryEntrySelection], DiaryMoveCopySheet.Mode) -> Void
    let onDeleteFood: (MealNutritionFood, String) -> Void
}

/// Clock-ordered meal slots for the personal or household Diary (Breakfast, Lunch, Snack, Dinner,
/// plus Brunch/Dessert/Other meals when populated). Dinner sits naturally within the meal flow.
struct DiaryMealListView: View {
    let model: NutritionDiaryModel
    let actions: DiaryRowActions
    @Binding var selection: Set<String>?

    private var visibleSlots: [DiaryMealSlot] {
        var slots = DiaryMealSlot.primarySlots
        for extra in [DiaryMealSlot.brunch, .dessert, .unslotted] {
            let hasMeals = !model.meals(in: extra).isEmpty || !model.mealRows(in: extra).isEmpty
            if hasMeals {
                slots.append(extra)
            }
        }
        return slots.sorted { lhs, rhs in
            let lIdx = DiaryMealSlot.allCases.firstIndex(of: lhs) ?? 99
            let rIdx = DiaryMealSlot.allCases.firstIndex(of: rhs) ?? 99
            return lIdx < rIdx
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            ForEach(visibleSlots) { slot in
                DiaryMealSlotCard(slot: slot, model: model, actions: actions, selection: $selection)
            }
        }
    }
}

private struct DiaryMealSlotCard: View {
    let slot: DiaryMealSlot
    let model: NutritionDiaryModel
    let actions: DiaryRowActions
    @Binding var selection: Set<String>?

    private var slotMeals: [NutritionMeal] {
        model.meals(in: slot)
    }

    private var slotMealRows: [EntityRow] {
        model.mealRows(in: slot)
    }

    private var primaryMealID: String? {
        slotMeals.first?.id ?? slotMealRows.first?.id
    }

    private var entriesForCurrentScope: [DiaryEntrySelection] {
        switch model.scope {
        case .person(let personID):
            guard let person = model.people.first(where: { $0.id == personID }) ?? model.primaryPerson else {
                return []
            }
            return model.foods(in: slot, for: person.id).map {
                DiaryEntrySelection(food: $0, personID: person.id)
            }
        case .both:
            return model.people.flatMap { person in
                model.foods(in: slot, for: person.id).map {
                    DiaryEntrySelection(food: $0, personID: person.id)
                }
            }
        }
    }

    private var plannedRecipeNamesWithoutPortions:
        [(mealID: String, recipeName: String, mealRecipeID: String)]
    {
        let assignedMealRecipeIDs: Set<String> = Set(
            entriesForCurrentScope.compactMap { entry in
                if case .recipe(let r) = entry.food { return r.mealRecipeId }
                return nil
            }
        )
        var unportioned: [(String, String, String)] = []
        for row in slotMealRows {
            for item in row.raw["recipes"]?.arrayValue ?? [] {
                guard let mealRecipeID = item["id"]?.stringValue,
                    !assignedMealRecipeIDs.contains(mealRecipeID)
                else { continue }
                let name = item["recipe"]?["name"]?.stringValue ?? "Planned recipe"
                unportioned.append((row.id, name, mealRecipeID))
            }
        }
        return unportioned
    }

    private var slotRollup: MacroRollup {
        var rollup = MacroRollup()
        for entry in entriesForCurrentScope where entry.food.countsAsProjected {
            rollup.add(food: entry.food)
        }
        return rollup
    }

    private var isSelecting: Bool { selection != nil }

    var body: some View {
        SheetCard(padding: 0, spacing: 0) {
            header
            if entriesForCurrentScope.isEmpty && plannedRecipeNamesWithoutPortions.isEmpty {
                if !isSelecting { emptySlotRow }
            } else {
                ForEach(entriesForCurrentScope) { entry in
                    SheetCardDivider(inset: CubbyTokens.Space.md)
                    DiaryFoodRowView(
                        entry: entry,
                        person: model.people.first(where: { $0.id == entry.personID })
                            ?? NutritionPersonOption(id: entry.personID, name: ""),
                        mark: model.mark(for: entry.food.markKey),
                        showPersonBadge: model.scope == .both,
                        hasOtherPerson: model.people.count > 1,
                        selection: $selection,
                        setIntent: { intent in
                            Task { await model.setIntent(intent, food: entry.food, personID: entry.personID) }
                        },
                        onEdit: { actions.onEditFood(entry.food, entry.personID) },
                        onLogForOtherPerson: { actions.onLogAgainForOtherPerson(entry.food, entry.personID) },
                        onAdjustRecipePortion: { mealRecipeID in
                            actions.onAdjustSharedPortions(
                                slot, entry.food.meal?.id ?? primaryMealID, mealRecipeID)
                        },
                        onMove: { actions.onMoveOrCopy([entry], .move) },
                        onCopy: { actions.onMoveOrCopy([entry], .copy) },
                        onDelete: { actions.onDeleteFood(entry.food, entry.personID) }
                    )
                }
                if !isSelecting {
                    ForEach(plannedRecipeNamesWithoutPortions, id: \.mealRecipeID) { item in
                        SheetCardDivider(inset: CubbyTokens.Space.md)
                        unportionedRecipeRow(item)
                    }
                }
            }
        }
    }

    private var header: some View {
        HStack(alignment: .center, spacing: CubbyTokens.Space.sm) {
            Image(slot.icon)
                .font(.subheadline)
                .foregroundStyle(AppDomain.cook.color)
                .frame(width: 24, height: 24)
                .background(
                    AppDomain.cook.surface, in: RoundedRectangle(cornerRadius: CubbyTokens.Radius.chip)
                )
                .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 2) {
                HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                    Text(slot.title)
                        .font(.cubbyTitle)
                        .foregroundStyle(CubbyTokens.foreground)
                        .accessibilityAddTraits(.isHeader)
                    if let meal = slotMeals.first, let customName = meal.name, !customName.isEmpty,
                        customName.caseInsensitiveCompare(slot.title) != .orderedSame
                    {
                        Text("· \(customName)")
                            .font(.caption)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                            .lineLimit(1)
                    }
                }
                if slotRollup.entryCount > 0 {
                    subtotalLine
                }
            }

            Spacer(minLength: CubbyTokens.Space.xs)

            if isSelecting {
                selectAllButton
            } else {
                if let meal = slotMeals.first {
                    mealMenu(meal)
                }
                Button {
                    actions.onLogInSlot(slot, primaryMealID)
                } label: {
                    Image(.add)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(CubbyTokens.interaction)
                        .frame(width: CubbyTokens.hitTarget, height: CubbyTokens.hitTarget)
                        .background(CubbyTokens.linkSurface, in: Circle().inset(by: 6))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Add food to \(slot.title)")
            }
        }
        .padding(.horizontal, CubbyTokens.Space.md)
        .padding(.vertical, CubbyTokens.Space.sm)
    }

    /// Meal subtotal: calories as the figure, macros as quieter grams.
    private var subtotalLine: some View {
        let rollup = slotRollup
        let prefix = rollup.hasEstimates ? "~" : ""
        let suffix = (rollup.hasPartial || rollup.hasUnavailable) ? "+" : ""
        let kcalText =
            rollup.hasKnownCalories ? "\(prefix)\(NutritionFormat.kcal(rollup.calories))\(suffix)" : "—"
        return WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
            Text("\(kcalText) kcal")
                .font(.caption.weight(.semibold).monospacedDigit())
                .foregroundStyle(CubbyTokens.foreground)
            Text("P \(NutritionFormat.grams(rollup.protein))g")
            Text("C \(NutritionFormat.grams(rollup.carbs))g")
            Text("F \(NutritionFormat.grams(rollup.fat))g")
        }
        .font(.caption.monospacedDigit())
        .foregroundStyle(CubbyTokens.graphiteSecondary)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(
            "\(slot.title) subtotal \(kcalText) kilocalories, protein \(NutritionFormat.grams(rollup.protein)) grams, carbs \(NutritionFormat.grams(rollup.carbs)) grams, fat \(NutritionFormat.grams(rollup.fat)) grams"
        )
    }

    private var selectAllButton: some View {
        let keys = Set(entriesForCurrentScope.map(\.id))
        let allSelected = !keys.isEmpty && keys.isSubset(of: selection ?? [])
        return Button(allSelected ? "Deselect" : "Select all") {
            guard var current = selection else { return }
            if allSelected { current.subtract(keys) } else { current.formUnion(keys) }
            selection = current
        }
        .font(.caption.weight(.medium))
        .disabled(keys.isEmpty)
        .frame(minHeight: CubbyTokens.hitTarget)
    }

    private func mealMenu(_ meal: NutritionMeal) -> some View {
        Menu {
            Button {
                actions.onRepeatMeal(meal)
            } label: {
                Label("Repeat meal", icon: .copy)
            }
            if !entriesForCurrentScope.isEmpty {
                Button {
                    actions.onMoveOrCopy(entriesForCurrentScope, .move)
                } label: {
                    Label("Move meal…", icon: .transfer)
                }
                Button {
                    actions.onMoveOrCopy(entriesForCurrentScope, .copy)
                } label: {
                    Label("Copy foods…", icon: .copy)
                }
                .disabled(entriesForCurrentScope.contains { $0.food.foodEntryID == nil })
            }
            Button {
                actions.onAdjustSharedPortions(slot, meal.id, nil)
            } label: {
                Label("Shared portions & leftovers", icon: .split)
            }
            NavigationLink(value: Route.entityDetail(.meal, id: meal.id)) {
                Label("Open meal record", icon: .open)
            }
        } label: {
            Image(.more)
                .font(.subheadline)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .frame(width: CubbyTokens.hitTarget, height: CubbyTokens.hitTarget)
                .contentShape(Rectangle())
        }
        .menuIndicator(.hidden)
        .accessibilityLabel("\(slot.title) actions")
    }

    private var emptySlotRow: some View {
        Button {
            actions.onLogInSlot(slot, primaryMealID)
        } label: {
            HStack(spacing: CubbyTokens.Space.xs) {
                Text("Add to \(slot.title.lowercased())")
                    .font(.subheadline)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                Spacer()
                Text("Log")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(CubbyTokens.interaction)
            }
            .padding(.horizontal, CubbyTokens.Space.md)
            .frame(minHeight: CubbyTokens.rowHeight)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func unportionedRecipeRow(
        _ item: (mealID: String, recipeName: String, mealRecipeID: String)
    ) -> some View {
        Button {
            actions.onAdjustSharedPortions(slot, item.mealID, item.mealRecipeID)
        } label: {
            HStack(alignment: .center, spacing: CubbyTokens.Space.sm) {
                Image(.recipe)
                    .font(.caption)
                    .foregroundStyle(AppDomain.cook.color)
                VStack(alignment: .leading, spacing: 2) {
                    Text(item.recipeName)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(CubbyTokens.foreground)
                    Text("Planned on this meal — set portions to count toward budgets")
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
                Spacer()
                StatusPill(text: "Portion", tone: .warning, symbol: .split)
            }
            .padding(.horizontal, CubbyTokens.Space.md)
            .padding(.vertical, CubbyTokens.Space.sm)
            .frame(minHeight: CubbyTokens.rowHeight)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

private struct DiaryFoodRowView: View {
    let entry: DiaryEntrySelection
    let person: NutritionPersonOption
    let mark: DiaryFoodMark?
    let showPersonBadge: Bool
    let hasOtherPerson: Bool
    @Binding var selection: Set<String>?
    let setIntent: (MealIntakeIntent) -> Void
    let onEdit: () -> Void
    let onLogForOtherPerson: () -> Void
    let onAdjustRecipePortion: (String) -> Void
    let onMove: () -> Void
    let onCopy: () -> Void
    let onDelete: () -> Void

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @ScaledMetric(relativeTo: .subheadline) private var thumbSize: CGFloat = 36

    private var food: MealNutritionFood { entry.food }

    private var recipeMealRecipeID: String? {
        if case .recipe(let r) = food { return r.mealRecipeId }
        return nil
    }

    private var isLeftover: Bool {
        if case .recipe(let r) = food { return r.sourceMealId != r.meal.id }
        return false
    }

    private var isSelected: Bool { selection?.contains(entry.id) ?? false }

    private var selectionTraits: AccessibilityTraits {
        guard selection != nil else { return [] }
        return isSelected ? [.isButton, .isSelected] : [.isButton]
    }

    var body: some View {
        let state = food.diaryState
        HStack(alignment: .center, spacing: CubbyTokens.Space.sm) {
            if selection != nil {
                Image(isSelected ? CubbyIcon.checkboxChecked : CubbyIcon.checkbox)
                    .font(.title3)
                    .foregroundStyle(isSelected ? CubbyTokens.interaction : CubbyTokens.graphiteSecondary)
                    .accessibilityHidden(true)
            }
            if !dynamicTypeSize.isAccessibilitySize {
                Thumb(
                    url: mark?.imageURL, size: thumbSize, symbol: food.diaryIcon, emoji: mark?.emoji,
                    contentMode: .fill
                )
                .accessibilityHidden(true)
            }
            VStack(alignment: .leading, spacing: 3) {
                titleLine(state: state)
                detailLine
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if selection == nil {
                actionsMenu
            }
        }
        .opacity(state == .skipped ? 0.55 : 1)
        .padding(.leading, CubbyTokens.Space.md)
        .padding(.trailing, selection == nil ? CubbyTokens.Space.xs : CubbyTokens.Space.md)
        .padding(.vertical, CubbyTokens.Space.sm)
        .frame(minHeight: CubbyTokens.rowHeight)
        .background(isSelected ? CubbyTokens.linkSurface : .clear)
        .contentShape(Rectangle())
        .onTapGesture(perform: primaryAction)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(selectionTraits)
        .accessibilityAction(.default, primaryAction)
        .accessibilityAction(named: "Mark eaten") { setIntent(.logged) }
        .accessibilityAction(named: "Plan for mealtime") { setIntent(.planned) }
        .accessibilityAction(named: "Skip") { setIntent(.skipped) }
        .accessibilityAction(named: "Move") { onMove() }
        .accessibilityActions { if recipeMealRecipeID == nil { Button("Copy", action: onCopy) } }
        .accessibilityAction(named: "Remove") { onDelete() }
        .contextMenu { menuItems }
    }

    private func primaryAction() {
        if var current = selection {
            if current.contains(entry.id) { current.remove(entry.id) } else { current.insert(entry.id) }
            selection = current
        } else if let mealRecipeID = recipeMealRecipeID {
            onAdjustRecipePortion(mealRecipeID)
        } else {
            onEdit()
        }
    }

    private func titleLine(state: NutritionEntryState) -> some View {
        WrappingFactsLayout(spacing: CubbyTokens.Space.xs) {
            foodTitle
            if showPersonBadge, !person.name.isEmpty {
                StatusPill(text: person.name, tone: .neutral)
            }
            if isLeftover {
                StatusPill(text: "Leftovers", tone: .neutral, symbol: .history)
            }
            if food.isEstimate {
                StatusPill(text: "Est.", tone: .warning)
            }
            if state != .logged {
                StatusPill(text: state.label, tone: state.pillTone, symbol: state.icon)
            }
        }
    }

    private var detailLine: some View {
        let amount = food.amountDescription
        return WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
            if let totals = food.totals {
                compactMacroLine(totals: totals)
            }
            if let source = food.sourceLabel {
                Text(source).font(.caption).foregroundStyle(CubbyTokens.graphiteSecondary)
            }
            HStack(spacing: 4) {
                Text(amount)
                if let weightText {
                    Text("(\(weightText))")
                }
            }
            .font(.caption.monospacedDigit())
            .foregroundStyle(CubbyTokens.graphiteSecondary)
        }
    }

    private var weightText: String? {
        guard let amount = food.amount, amount.unit != "g", let weight = food.weight else { return nil }
        return Self.weightText(weight)
    }

    private var actionsMenu: some View {
        Menu {
            menuItems
        } label: {
            Image(.more)
                .font(.subheadline)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .frame(width: CubbyTokens.hitTarget, height: CubbyTokens.hitTarget)
                .contentShape(Rectangle())
        }
        .menuIndicator(.hidden)
        .accessibilityLabel("Actions for \(food.name)")
    }

    @ViewBuilder private var menuItems: some View {
        if let mealRecipeID = recipeMealRecipeID {
            Button {
                onAdjustRecipePortion(mealRecipeID)
            } label: {
                Label("Adjust portion", icon: .split)
            }
        } else {
            Button(action: onEdit) {
                Label("Edit amount", icon: .edit)
            }
        }
        Button(action: onMove) {
            Label("Move to…", icon: .transfer)
        }
        if recipeMealRecipeID == nil {
            Button(action: onCopy) {
                Label("Copy to…", icon: .copy)
            }
            if hasOtherPerson {
                Button(action: onLogForOtherPerson) {
                    Label("Log for other person", icon: .people)
                }
            }
        }
        Divider()
        Button("Mark eaten", systemImage: CubbyIcon.check.systemName) { setIntent(.logged) }
        Button("Plan for mealtime", systemImage: CubbyIcon.pending.systemName) { setIntent(.planned) }
        Button("Skip", systemImage: CubbyIcon.excluded.systemName) { setIntent(.skipped) }
        Divider()
        Button(role: .destructive, action: onDelete) {
            Label(recipeMealRecipeID == nil ? "Remove food" : "Remove portion", icon: .delete)
        }
    }

    @ViewBuilder private var foodTitle: some View {
        switch food {
        case .recipe(let r):
            RecordReferenceLink(ref: RecordReference(entity: .recipe, id: r.recipeId, title: food.name))
                .font(.subheadline.weight(.semibold))
        case .product(let p):
            RecordReferenceLink(
                ref: RecordReference(entity: .product, id: p.productId.rawValue, title: food.name)
            )
            .font(.subheadline.weight(.semibold))
        case .ingredient(let i):
            RecordReferenceLink(
                ref: RecordReference(entity: .ingredient, id: i.ingredientId, title: food.name)
            )
            .font(.subheadline.weight(.semibold))
        case .manual, .unrecognized:
            Text(food.name)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(CubbyTokens.foreground)
        }
    }

    private func compactMacroLine(totals: MealTotals) -> some View {
        let prefix = food.isEstimate ? "~" : ""
        let kcal = ValueFormat.compactEstimate(totals.macros.calories, unit: .kcal)
        let protein = ValueFormat.compactEstimate(totals.macros.protein, unit: .macro)
        let carbs = ValueFormat.compactEstimate(totals.macros.carbs, unit: .macro)
        let fat = ValueFormat.compactEstimate(totals.macros.fat, unit: .macro)
        return HStack(spacing: CubbyTokens.Space.sm) {
            Text(kcal == "—" ? "— kcal" : "\(prefix)\(kcal) kcal")
                .font(.caption.weight(.semibold).monospacedDigit())
                .foregroundStyle(CubbyTokens.foreground)
            Text("P \(protein == "—" ? "—" : "\(protein)g")")
            Text("C \(carbs == "—" ? "—" : "\(carbs)g")")
            Text("F \(fat == "—" ? "—" : "\(fat)g")")
            if totals.macros.containsPartialEstimate {
                SummaryFloorMarker()
            }
        }
        .font(.caption.monospacedDigit())
        .foregroundStyle(CubbyTokens.graphiteSecondary)
    }

    private static func weightText(_ weight: MeasureEstimate) -> String {
        switch weight {
        case .complete(let known)
        where known.upper == nil || abs((known.upper ?? known.lower) - known.lower) < 0.5:
            return ValueFormat.dualWeight(grams: known.lower)
        default:
            return "\(ValueFormat.compactEstimate(weight, unit: .macro)) g"
        }
    }
}
