import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// Capture paths beside the search bar. Leftovers lead, with how many batches are open, because a
/// shared dish is logged from them most often.
struct DiaryQuickCaptureBar: View {
    let openBatches: Int
    let onQuickMacros: () -> Void
    let onLeftovers: () -> Void
    let onRepeatDay: () -> Void

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: CubbyTokens.Space.sm) {
                CubbyButton(
                    openBatches > 0 ? "Leftovers (\(openBatches))" : "Portions",
                    icon: .split, role: .secondary, action: onLeftovers
                )
                .accessibilityLabel(
                    openBatches > 0
                        ? "Portions and leftovers, \(openBatches) open \(openBatches == 1 ? "batch" : "batches")"
                        : "Shared portions"
                )
                .accessibilityIdentifier("nutrition.action.leftovers")
                CubbyButton("Quick macros", icon: .calories, role: .secondary, action: onQuickMacros)
                    .accessibilityIdentifier("nutrition.action.quickMacros")
                CubbyButton("Repeat", icon: .copy, role: .secondary, action: onRepeatDay)
                    .accessibilityIdentifier("nutrition.action.repeatDay")
            }
            .padding(.vertical, CubbyTokens.Space.xs)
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

            captureButton(
                .scanBarcode, label: "Scan barcode", id: "nutrition.action.barcode", action: onBarcode)
            captureButton(.camera, label: "Photo estimate", id: "nutrition.action.photo", action: onPhoto)
            captureButton(
                .activity, label: "Voice estimate", id: "nutrition.action.voice", action: onVoice)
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
    let canResolveDuplicates: Bool
    let onResolveDuplicates: () -> Void
    let onDelete: () -> Void
    let onDone: () -> Void

    var body: some View {
        HStack(spacing: CubbyTokens.Space.sm) {
            Text("\(count) selected")
                .font(.subheadline.weight(.medium).monospacedDigit())
                .foregroundStyle(CubbyTokens.foreground)
                .lineLimit(1)
                .layoutPriority(1)
            Spacer(minLength: CubbyTokens.Space.xs)
            Menu("Actions") {
                Button("Move", action: onMove)
                Button("Copy", action: onCopy).disabled(!canRepeat)
                if canResolveDuplicates {
                    Button("Review duplicates", action: onResolveDuplicates)
                }
                Button("Remove selected", role: .destructive, action: onDelete)
            }
            .disabled(count == 0)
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
    let onShowSources: (DiaryEntrySelection) -> Void
}

/// The day's meals in clock order, each with its photos, then one row to start the meals that are
/// not there yet.
struct DiaryMealListView: View {
    let model: NutritionDiaryModel
    let actions: DiaryRowActions
    @Binding var selection: Set<String>?

    var body: some View {
        let all = model.mealCards
        let cards = all.filter { !$0.isBlank }
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            ForEach(cards) { card in
                DiaryMealCardView(card: card, model: model, actions: actions, selection: $selection)
            }
            if selection == nil {
                let used = Set(cards.map(\.slot))
                DiaryAddMealRow(
                    slots: DiaryMealSlot.primarySlots.filter { !used.contains($0) },
                    isDayEmpty: cards.isEmpty
                ) { slot in
                    actions.onLogInSlot(slot, all.first { $0.slot == slot }?.mealID)
                }
            }
        }
    }
}

/// The everyday meals with nothing on them, as one row instead of an empty card each.
private struct DiaryAddMealRow: View {
    let slots: [DiaryMealSlot]
    let isDayEmpty: Bool
    let onAdd: (DiaryMealSlot) -> Void

    var body: some View {
        if !slots.isEmpty {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text(isDayEmpty ? "Nothing logged yet. Start a meal." : "Add a meal")
                    .font(.subheadline)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
                    ForEach(slots) { slot in
                        CubbyButton(slot.title, icon: slot.icon, role: .secondary) { onAdd(slot) }
                            .accessibilityLabel("Add to \(slot.title.lowercased())")
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("nutrition.diary.addMeal")
        }
    }
}

private struct DiaryMealCardView: View {
    let card: DiaryMealCard
    let model: NutritionDiaryModel
    let actions: DiaryRowActions
    @Binding var selection: Set<String>?

    private var isSelecting: Bool { selection != nil }
    private var showsEveryone: Bool { model.scope == .both }

    var body: some View {
        SheetCard(padding: 0, spacing: 0) {
            header
            ForEach(DiaryFoodGroup.groups(card.entries)) { group in
                Separator(inset: CubbyTokens.Space.md)
                if let shared = group.entries.first, group.entries.count > 1, showsEveryone {
                    DiarySharedFoodTitle(food: shared.food, mark: model.mark(for: shared.food.markKey))
                    ForEach(group.entries) { foodRow($0, isShared: true) }
                } else {
                    ForEach(group.entries) { foodRow($0, isShared: false) }
                }
            }
            if !isSelecting {
                if card.entries.isEmpty, !card.otherEaters.isEmpty {
                    Separator(inset: CubbyTokens.Space.md)
                    Text("\(card.otherEaters.formatted(.list(type: .and))) ate this. No portion for you yet.")
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(CubbyTokens.Space.md)
                }
                ForEach(card.unportioned) { recipe in
                    Separator(inset: CubbyTokens.Space.md)
                    unportionedRecipeRow(recipe)
                }
            }
        }
    }

    private func foodRow(_ entry: DiaryEntrySelection, isShared: Bool) -> some View {
        DiaryFoodRowView(
            entry: entry,
            person: model.people.first(where: { $0.id == entry.personID })
                ?? NutritionPersonOption(id: entry.personID, name: ""),
            mark: model.mark(for: entry.food.markKey),
            showPersonBadge: showsEveryone,
            isUnderSharedTitle: isShared,
            hasOtherPerson: model.people.count > 1,
            selection: $selection,
            setIntent: { intent in
                Task { await model.setIntent(intent, food: entry.food, personID: entry.personID) }
            },
            onEdit: { actions.onEditFood(entry.food, entry.personID) },
            onLogForOtherPerson: { actions.onLogAgainForOtherPerson(entry.food, entry.personID) },
            onAdjustRecipePortion: { mealRecipeID in
                actions.onAdjustSharedPortions(card.slot, card.mealID, mealRecipeID)
            },
            onShowSources: { actions.onShowSources(entry) },
            onMove: { actions.onMoveOrCopy([entry], .move) },
            onCopy: { actions.onMoveOrCopy([entry], .copy) },
            onDelete: { actions.onDeleteFood(entry.food, entry.personID) }
        )
    }

    private var header: some View {
        HStack(alignment: .top, spacing: CubbyTokens.Space.md) {
            MealLeadPhoto(photos: card.photos, mealName: card.title)
            identity
                .frame(maxWidth: .infinity, alignment: .leading)
            HStack(spacing: 0) { controls }
        }
        .padding(.leading, CubbyTokens.Space.md)
        .padding(.trailing, CubbyTokens.Space.xs)
        .padding(.vertical, CubbyTokens.Space.md)
    }

    private var identity: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            if card.name != nil {
                Label(card.slot.title, icon: card.slot.icon)
                    .font(.cubbyLabel)
                    .foregroundStyle(AppDomain.cook.color)
            }
            title
            shares
        }
    }

    @ViewBuilder private var title: some View {
        if let mealID = card.mealID, !isSelecting {
            NavigationLink(value: Route.entityDetail(.meal, id: mealID)) { titleText }
                .buttonStyle(.plain)
                .accessibilityHint("Opens the meal with its photos, yields and portions")
        } else {
            titleText
        }
    }

    private var titleText: some View {
        Text(card.title)
            .font(.cubbyTitle)
            .foregroundStyle(CubbyTokens.foreground)
            .multilineTextAlignment(.leading)
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityAddTraits(.isHeader)
    }

    /// What each person in view gets from this meal.
    @ViewBuilder private var shares: some View {
        if showsEveryone {
            ForEach(model.people) { person in
                let foods = card.entries.filter { $0.personID == person.id }.map(\.food)
                if !foods.isEmpty { shareLine(DiaryShare(foods: foods), name: person.name) }
            }
        } else if !card.entries.isEmpty {
            shareLine(DiaryShare(foods: card.entries.map(\.food)), name: nil)
        }
    }

    private func shareLine(_ share: DiaryShare, name: String?) -> some View {
        WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
            if let name {
                Text(name)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(CubbyTokens.foregroundSecondary)
            }
            Text(share.nutrition.label(.calories))
                .font(.caption.weight(.semibold).monospacedDigit())
                .foregroundStyle(CubbyTokens.foreground)
            Text("P \(share.nutrition.label(.protein))")
                .font(.caption.monospacedDigit())
                .foregroundStyle(CubbyTokens.graphiteSecondary)
            if let cost = share.costLabel {
                Text(cost)
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(name ?? card.title) total: \(share.spoken)")
    }

    @ViewBuilder private var controls: some View {
        if isSelecting {
            selectAllButton
        } else {
            if let mealID = card.mealID { mealMenu(mealID) }
            Button {
                actions.onLogInSlot(card.slot, card.mealID)
            } label: {
                Image(.add)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(CubbyTokens.interaction)
                    .frame(width: CubbyTokens.hitTarget, height: CubbyTokens.hitTarget)
                    .background(CubbyTokens.linkSurface, in: Circle().inset(by: 6))
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Add food to \(card.title)")
        }
    }

    private var selectAllButton: some View {
        let keys = Set(card.entries.map(\.id))
        let allSelected = !keys.isEmpty && keys.isSubset(of: selection ?? [])
        return Button(allSelected ? "Deselect" : "Select all") {
            guard var current = selection else { return }
            if allSelected { current.subtract(keys) } else { current.formUnion(keys) }
            selection = current
        }
        .font(.caption.weight(.medium))
        .disabled(keys.isEmpty)
        .frame(minHeight: CubbyTokens.hitTarget)
        .padding(.trailing, CubbyTokens.Space.sm)
    }

    private func mealMenu(_ mealID: String) -> some View {
        Menu {
            NavigationLink(value: Route.entityDetail(.meal, id: mealID)) {
                Label("Open meal", icon: .open)
            }
            Button {
                actions.onAdjustSharedPortions(card.slot, mealID, nil)
            } label: {
                Label("Shared portions & leftovers", icon: .split)
            }
            Divider()
            if let meal = card.meal {
                Button {
                    actions.onRepeatMeal(meal)
                } label: {
                    Label("Repeat meal", icon: .copy)
                }
            }
            if !card.entries.isEmpty {
                Button {
                    actions.onMoveOrCopy(card.entries, .move)
                } label: {
                    Label("Move meal…", icon: .transfer)
                }
                Button {
                    actions.onMoveOrCopy(card.entries, .copy)
                } label: {
                    Label("Copy foods…", icon: .copy)
                }
                .disabled(card.entries.contains { $0.food.foodEntryID == nil })
            }
        } label: {
            Image(.more)
                .font(.subheadline)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .frame(width: CubbyTokens.hitTarget, height: CubbyTokens.hitTarget)
                .contentShape(Rectangle())
        }
        .menuIndicator(.hidden)
        .accessibilityLabel("\(card.title) actions")
    }

    private func unportionedRecipeRow(_ recipe: DiaryMealCard.UnportionedRecipe) -> some View {
        Button {
            actions.onAdjustSharedPortions(card.slot, card.mealID, recipe.id)
        } label: {
            HStack(alignment: .center, spacing: CubbyTokens.Space.sm) {
                Image(.recipe)
                    .font(.caption)
                    .foregroundStyle(AppDomain.cook.color)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Text(recipe.name)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(CubbyTokens.foreground)
                    Text("Nobody has a portion yet. Set portions to count it.")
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

/// A dish more than one person ate, named once above each person's portion.
private struct DiarySharedFoodTitle: View {
    let food: MealNutritionFood
    let mark: DiaryFoodMark?

    @ScaledMetric(relativeTo: .subheadline) private var thumbSize: CGFloat = 28

    var body: some View {
        HStack(alignment: .center, spacing: CubbyTokens.Space.sm) {
            MediaCover(
                url: mark?.imageURL, size: thumbSize, symbol: food.diaryIcon, emoji: mark?.emoji,
                contentMode: .fill
            )
            .accessibilityHidden(true)
            DiaryFoodName(food: food)
        }
        .padding(.horizontal, CubbyTokens.Space.md)
        .padding(.top, CubbyTokens.Space.sm)
    }
}

/// A food's name, linked to its record where it has one.
struct DiaryFoodName: View {
    let food: MealNutritionFood
    var isSkipped: Bool = false
    var interactiveLink: Bool = true

    var body: some View {
        Group {
            if interactiveLink, let reference {
                RecordReferenceLink(ref: reference)
                    .strikethrough(isSkipped)
            } else {
                Text(food.name)
                    .foregroundStyle(isSkipped ? CubbyTokens.graphiteSecondary : CubbyTokens.foreground)
                    .strikethrough(isSkipped)
            }
        }
        .font(.subheadline.weight(.semibold))
    }

    private var reference: RecordReference? {
        food.markKey.map { RecordReference(entity: $0.entity, id: $0.id, title: food.name) }
    }
}

private struct DiaryFoodRowView: View {
    let entry: DiaryEntrySelection
    let person: NutritionPersonOption
    let mark: DiaryFoodMark?
    let showPersonBadge: Bool
    /// The dish is already named above, so the row names the person instead.
    let isUnderSharedTitle: Bool
    let hasOtherPerson: Bool
    @Binding var selection: Set<String>?
    let setIntent: (MealIntakeIntent) -> Void
    let onEdit: () -> Void
    let onLogForOtherPerson: () -> Void
    let onAdjustRecipePortion: (String) -> Void
    let onShowSources: () -> Void
    let onMove: () -> Void
    let onCopy: () -> Void
    let onDelete: () -> Void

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
        let hasRecordLink = !isUnderSharedTitle && food.markKey != nil
        Group {
            if selection != nil {
                Button(action: primaryAction) {
                    HStack(alignment: .center, spacing: CubbyTokens.Space.sm) {
                        Image(isSelected ? CubbyIcon.checkboxChecked : CubbyIcon.checkbox)
                            .font(.title3)
                            .foregroundStyle(
                                isSelected ? CubbyTokens.interaction : CubbyTokens.graphiteSecondary
                            )
                            .accessibilityHidden(true)
                        rowMedia
                        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                            titleLine(state: state, interactiveLink: false)
                            detailLine
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(selectionTraits)
            } else {
                HStack(alignment: .center, spacing: CubbyTokens.Space.sm) {
                    if hasRecordLink {
                        rowMedia
                        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                            titleLine(state: state, interactiveLink: true)
                            Button(action: primaryAction) {
                                detailLine
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(
                                recipeMealRecipeID == nil
                                    ? "Edit \(food.name)" : "Adjust portion for \(food.name)"
                            )
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    } else {
                        Button(action: primaryAction) {
                            HStack(alignment: .center, spacing: CubbyTokens.Space.sm) {
                                rowMedia
                                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                                    titleLine(state: state, interactiveLink: false)
                                    detailLine
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                    actionsMenu
                }
                .accessibilityElement(children: .contain)
                .accessibilityActions {
                    Button(
                        recipeMealRecipeID == nil ? "Edit amount" : "Adjust portion", action: primaryAction)
                    Button("Mark eaten") { setIntent(.logged) }
                    Button("Plan for mealtime") { setIntent(.planned) }
                    Button("Skip") { setIntent(.skipped) }
                    Button("Nutrition and sources", action: onShowSources)
                    Button("Move", action: onMove)
                    if recipeMealRecipeID == nil { Button("Copy", action: onCopy) }
                    Button("Remove", action: onDelete)
                }
                .contextMenu { menuItems }
            }
        }
        .padding(.leading, CubbyTokens.Space.md)
        .padding(.trailing, selection == nil ? CubbyTokens.Space.xs : CubbyTokens.Space.md)
        .padding(.vertical, CubbyTokens.Space.sm)
        .frame(minHeight: CubbyTokens.rowHeight)
        .background(isSelected ? CubbyTokens.linkSurface : .clear)
    }

    @ViewBuilder private var rowMedia: some View {
        if !isUnderSharedTitle {
            MediaCover(
                url: mark?.imageURL, size: thumbSize, symbol: food.diaryIcon, emoji: mark?.emoji,
                contentMode: .fill
            )
            .accessibilityHidden(true)
        }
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

    private func titleLine(state: NutritionEntryState, interactiveLink: Bool) -> some View {
        let isSkipped = state == .skipped
        return WrappingFactsLayout(spacing: CubbyTokens.Space.xs) {
            if isUnderSharedTitle {
                Text(person.name)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(isSkipped ? CubbyTokens.graphiteSecondary : CubbyTokens.foreground)
                    .strikethrough(isSkipped)
            } else {
                DiaryFoodName(food: food, isSkipped: isSkipped, interactiveLink: interactiveLink)
                if showPersonBadge, !person.name.isEmpty {
                    StatusPill(text: person.name, tone: .neutral)
                }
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
                if totals.stale == true {
                    StatusPill(text: "Stale nutrition", tone: .warning)
                }
                let rollup = rollup(totals)
                DiaryMacroFacts(rollup: rollup)
                if DiaryNutrient.allCases.dropLast().contains(where: {
                    rollup[$0].bounds != nil && rollup[$0].hasUnknownContribution
                }) {
                    SummaryFloorMarker()
                }
                if let cost = DiaryShare(foods: [food]).costLabel {
                    Text(cost)
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                        .accessibilityLabel("Cost \(MeasuredText.spoken(food.cost, style: .currency))")
                }
            }
            if let source = food.sourceLabel {
                Text(source).font(.caption).foregroundStyle(CubbyTokens.graphiteSecondary)
            }
            HStack(spacing: CubbyTokens.Space.xs) {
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
        return MeasuredText.weight(MeasuredAmount(weight))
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
        Button(action: onShowSources) {
            Label("Nutrition and sources", icon: .breakdown)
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
        DestructiveButton(
            recipeMealRecipeID == nil ? "Remove food" : "Remove portion",
            icon: .delete,
            action: onDelete
        )
    }

    private func rollup(_ totals: MealTotals) -> MacroRollup {
        var rollup = MacroRollup()
        rollup.add(totals: totals)
        rollup.hasEstimates = food.isEstimate
        return rollup
    }

}

/// Calories as the figure and macros as quieter grams, one wrapping item each so a range moves to
/// the next line whole. Each reads its full nutrient name and unit.
private struct DiaryMacroFacts: View {
    let rollup: MacroRollup

    var body: some View {
        Text(rollup.label(.calories))
            .font(.caption.weight(.semibold).monospacedDigit())
            .foregroundStyle(CubbyTokens.foreground)
            .accessibilityLabel(rollup.spoken(.calories))
        ForEach([DiaryNutrient.protein, .carbs, .fat]) { nutrient in
            Text("\(nutrient.initial) \(rollup.label(nutrient))")
                .font(.caption.monospacedDigit())
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .accessibilityLabel(rollup.spoken(nutrient))
        }
    }
}
