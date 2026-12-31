import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import Foundation
import SwiftUI

/// Shared live budget impact preview rendered across Quick Log, Barcode, Photo/Voice,
/// and Shared Portions sheets so diners immediately see how a log affects one or both budgets.
struct LiveBudgetImpactStrip: View {
    let impacts: [BudgetImpactPreview]

    var body: some View {
        if !impacts.isEmpty {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                Text(
                    impacts.count > 1
                        ? SharedCopy.Nutrition.bothBudgetsAfterSaving
                        : SharedCopy.Nutrition.budgetAfterSaving
                )
                .cubbyEyebrow()
                ForEach(impacts) { item in
                    HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                            Text(item.personName)
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(CubbyTokens.foreground)
                            WrappingFactsLayout(spacing: CubbyTokens.Space.xs) {
                                Text(item.isReplacing ? "Portion" : "Adds")
                                metric(item.portion.label(.calories), nutrient: .calories)
                                metric(item.portion.label(.protein), nutrient: .protein)
                            }
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                        }
                        Spacer(minLength: CubbyTokens.Space.sm)
                        VStack(alignment: .trailing, spacing: CubbyTokens.Space.xs) {
                            let calories = item.goalProgress(.calories)
                            metric(
                                calories?.label(style: .calories)
                                    ?? "\(item.resulting.label(.calories)) total", nutrient: .calories
                            )
                            .font(.subheadline.weight(.semibold).monospacedDigit())
                            .foregroundStyle(
                                calories?.isOver == true ? CubbyTokens.urgency : CubbyTokens.foreground)
                            if let protein = item.goalProgress(.protein) {
                                metric("Protein: \(protein.label(style: .grams))", nutrient: .protein)
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                            }
                        }
                        .multilineTextAlignment(.trailing)
                    }
                    .padding(CubbyTokens.Space.sm)
                    .background(
                        RoundedRectangle(cornerRadius: CubbyTokens.Radius.well, style: .continuous)
                            .fill(CubbyTokens.well)
                    )
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(spoken(item))
                }
            }
        }
    }

    private func metric(_ text: String, nutrient: DiaryNutrient) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
            NutritionMetricIcon(icon: nutrient.icon)
            Text(text)
        }
    }

    private func spoken(_ item: BudgetImpactPreview) -> String {
        let after =
            item.goalProgress(.calories).map { "calories \($0.spoken(style: .calories))" }
            ?? "\(item.resulting.spoken(.calories)) in total"
        let protein = item.goalProgress(.protein).map { ", protein \($0.spoken(style: .grams))" } ?? ""
        return
            "\(item.personName), \(item.isReplacing ? "portion" : "adds") \(item.portion.spokenSummary([.calories, .protein])). After saving, \(after)\(protein)"
    }
}

/// Unified Diary logging sheet: Search (Products, Ingredients, Recipes, USDA), Recent & Frequent
/// one-tap foods, Quick Macros, and Edit Food Entry — with single-person or Log-for-Both support.
struct QuickLogFoodSheet: View {
    enum Mode: Hashable {
        case search
        case quickMacros
    }

    struct EditingContext: Identifiable {
        let id = UUID()
        let food: MealNutritionFood
        let personID: String
    }

    let model: NutritionDiaryModel
    let initialSlot: DiaryMealSlot
    let initialMealID: String?
    let editing: EditingContext?
    let onOpenBarcode: () -> Void
    let onOpenPhoto: () -> Void
    let onOpenVoice: () -> Void
    let onOpenCombination: (DiaryCombinationItem, DiaryMealSlot) -> Void
    let focusSearch: Bool

    @Environment(\.dismiss) private var dismiss
    @FocusState private var searchFocused: Bool

    @State private var mode: Mode
    @State private var selectedSlot: DiaryMealSlot
    @State private var selectedPersonID: String
    @State private var logForBoth = false
    @State private var secondPersonScale: Double = 1.0

    // Search & selection state
    @State private var query = ""
    @State private var searchHits: [NutritionDiaryModel.FoodSearchHit] = []
    @State private var completedSearch: String?
    @State private var searchError: String?
    @State private var searchRetry = 0
    @State private var selectedHit: NutritionDiaryModel.FoodSearchHit?
    @State private var selectedRecent: RecentFrequentFood?
    @State private var selectedRecipe: RecipeQuickLogSheet.Recipe?
    @State private var loadedCatalogNutrition: (request: CatalogRequest, nutrition: CatalogFoodNutrition)?
    @State private var showingNutritionEditor = false
    @State private var catalogRevision = 0
    private typealias PortionUnit = FoodPortionContext.Unit
    private typealias MemberAmountDraft = FoodPortionContext.Draft

    @State private var memberDrafts: [String: MemberAmountDraft] = [:]
    @State private var usualAmounts: (request: FoodPortionHistoryRequest, defaults: [String: DiaryAmount])?
    @State private var amountValueText = "100"
    @State private var amountUnit = "g"
    @State private var namedPortion: RecipeScaling.FoodPortionOption?
    @State private var savedPortionDescription: String?
    @State private var loadedUsdaBasis: (fdcID: Int, basis: RecipeScaling.FoodBasis)?

    // Quick macros / manual entry state
    @State private var manualName = ""
    @State private var caloriesText = ""
    @State private var proteinText = ""
    @State private var carbsText = ""
    @State private var fatText = ""
    @State private var fiberText = ""
    @State private var isEstimate = false

    @State private var isSaving = false
    @State private var errorMessage: String?

    @State private var resolvedUsualRequest: FoodPortionHistoryRequest?
    @State private var catalogFailure: (request: CatalogRequest, message: String)?

    private var usesMemberDrafts: Bool {
        editing == nil && mode == .search && (catalogSubject != nil || selectedFdcID != nil)
    }

    private func memberDraft(for personID: String) -> MemberAmountDraft {
        if let draft = memberDrafts[personID] { return draft }
        let history = usualAmounts.flatMap {
            $0.request.subject == catalogSubject && $0.request.slot == selectedSlot
                ? $0.defaults[personID] : nil
        }
        if let recent = selectedRecent, recent.fdcID != nil, recent.lastEaterID == personID,
            let last = recent.lastAmount
        {
            return .init(.init(value: last.value, unit: last.unit))
        }
        return MemberAmountDraft(history ?? portionContext.defaultAmount)
    }

    private var isCatalogReady: Bool { catalogSubject == nil || catalogNutrition != nil }

    private var portionContext: FoodPortionContext {
        if let unit = selectedUsdaUnit {
            return .init(
                basisUnit: unit, serving: usdaServingAmount.map { .init(value: $0, unit: unit) },
                namedOptions: namedOptions, allowsCustomUnits: false)
        }
        return catalogNutrition?.portionContext ?? .init()
    }

    private var selectedUsdaUnit: String? {
        if case .usdaFood(_, let unit, _, _, _, _) = selectedHit?.kind { return unit }
        if selectedRecent?.fdcID != nil { return selectedRecent?.lastAmount?.unit ?? "g" }
        return nil
    }

    private var selectedFdcID: Int? {
        if case .usdaFood(let id, _, _, _, _, _) = selectedHit?.kind { return id }
        return selectedRecent?.fdcID
    }

    private var matchingUsdaBasis: RecipeScaling.FoodBasis? {
        guard let loadedUsdaBasis, loadedUsdaBasis.fdcID == selectedFdcID,
            loadedUsdaBasis.basis.unit == selectedUsdaUnit
        else { return nil }
        return loadedUsdaBasis.basis
    }

    private var usdaServingAmount: Double? {
        selectedHit?.usdaServingAmount ?? matchingUsdaBasis?.serving
    }

    private var namedOptions: [RecipeScaling.FoodPortionOption] {
        guard selectedUsdaUnit == "g" else { return [] }
        return matchingUsdaBasis?.options ?? selectedHit?.usdaPortions ?? []
    }

    init(
        model: NutritionDiaryModel,
        initialMode: Mode = .search,
        initialSlot: DiaryMealSlot,
        initialMealID: String? = nil,
        editing: EditingContext? = nil,
        focusSearch: Bool = false,
        onOpenBarcode: @escaping () -> Void = {},
        onOpenPhoto: @escaping () -> Void = {},
        onOpenVoice: @escaping () -> Void = {},
        onOpenCombination: @escaping (DiaryCombinationItem, DiaryMealSlot) -> Void = { _, _ in }
    ) {
        self.model = model
        self.initialSlot = initialSlot
        self.initialMealID = initialMealID
        self.editing = editing
        self.onOpenBarcode = onOpenBarcode
        self.onOpenPhoto = onOpenPhoto
        self.onOpenVoice = onOpenVoice
        self.onOpenCombination = onOpenCombination
        self.focusSearch = focusSearch

        let editingDraft = editing.flatMap { DiaryLogDraft(food: $0.food, personID: $0.personID) }
        let startMode: Mode
        if let editing {
            if case .manual = editing.food, editingDraft?.fdcID == nil {
                startMode = .quickMacros
            } else {
                startMode = .search
            }
        } else {
            startMode = initialMode
        }
        let initialPerson =
            editing?.personID ?? model.activePersonID ?? model.people.first?.id ?? ""
        _mode = State(initialValue: startMode)  // state-init-ok
        _selectedSlot = State(initialValue: initialSlot)  // state-init-ok
        _selectedPersonID = State(initialValue: initialPerson)  // state-init-ok

        if let editing {
            _isEstimate = State(initialValue: editing.food.isEstimate)  // state-init-ok
            if let amt = editing.food.amount {
                let amount = DiaryAmount(value: amt.value, unit: amt.unit)
                _amountValueText = State(initialValue: amount.editingText)  // state-init-ok
                _amountUnit = State(initialValue: amount.unit)  // state-init-ok
            } else if case .manual = editing.food {
                _amountValueText = State(initialValue: "")  // state-init-ok
            }
            switch editing.food {
            case .product(let p):
                let hit = NutritionDiaryModel.FoodSearchHit(
                    id: "product:\(p.productId.rawValue)", title: p.name, subtitle: nil,
                    kind: .product(id: p.productId.rawValue))
                _selectedHit = State(initialValue: hit)  // state-init-ok
            case .ingredient(let i):
                let hit = NutritionDiaryModel.FoodSearchHit(
                    id: "ingredient:\(i.ingredientId)", title: i.name, subtitle: nil,
                    kind: .ingredient(id: i.ingredientId))
                _selectedHit = State(initialValue: hit)  // state-init-ok
            case .manual(let m):
                if let fdcID = editingDraft?.fdcID {
                    let description = editingDraft?.portionDescription
                    _savedPortionDescription = State(initialValue: description)  // state-init-ok
                    let usda = (m.nutritionProvenance.valueIfPresent ?? nil)?.usda
                    let per100 = m.amount.flatMap { $0.value > 0 ? 100 / $0.value : nil }
                    let nutrients = per100.map { factor in m.nutrients.mapValues { $0 * factor } } ?? [:]
                    _selectedHit = State(
                        initialValue: .init(  // state-init-ok
                            id: "usda:\(fdcID)", title: m.name, subtitle: usda?.dataTypeLabel,
                            kind: .usdaFood(
                                fdcID: fdcID, basisUnit: m.amount?.unit ?? "g",
                                kcalPer100: nutrients["kcal"], proteinPer100: nutrients["protein"],
                                carbsPer100: nutrients["carbs"], fatPer100: nutrients["fat"])))
                    break
                }
                let kcal = m.nutrients["kcal"].map { ValueFormat.number($0) } ?? ""
                let protein = m.nutrients["protein"].map { ValueFormat.number($0) } ?? ""
                let carbs = m.nutrients["carbs"].map { ValueFormat.number($0) } ?? ""
                let fat = m.nutrients["fat"].map { ValueFormat.number($0) } ?? ""
                let fiber = m.nutrients["fiber"].map { ValueFormat.number($0) } ?? ""
                _manualName = State(initialValue: m.name)  // state-init-ok
                _caloriesText = State(initialValue: kcal)  // state-init-ok
                _proteinText = State(initialValue: protein)  // state-init-ok
                _carbsText = State(initialValue: carbs)  // state-init-ok
                _fatText = State(initialValue: fat)  // state-init-ok
                _fiberText = State(initialValue: fiber)  // state-init-ok
            case .recipe, .unrecognized:
                break
            }
        } else if initialMode == .quickMacros {
            _isEstimate = State(initialValue: true)  // state-init-ok
            _amountValueText = State(initialValue: "1")  // state-init-ok
            _amountUnit = State(initialValue: "serving")  // state-init-ok
        }
    }

    private var otherPerson: NutritionPersonOption? {
        model.people.first(where: { $0.id != selectedPersonID })
    }

    private var editingEntryID: String? { editing?.food.foodEntryID }

    private var primaryAmountDraft: MemberAmountDraft {
        if usesMemberDrafts { return memberDraft(for: selectedPersonID) }
        return .init(
            valueText: amountValueText, unit: namedPortion.map(PortionUnit.named) ?? .custom(amountUnit))
    }

    private func parsedAmount(_ draft: MemberAmountDraft) -> (value: Double, unit: String)? {
        portionContext.stored(draft).map { ($0.value, $0.unit) }
    }

    private var parsedAmount: (value: Double, unit: String)? { parsedAmount(primaryAmountDraft) }

    private var portionDescription: String? {
        namedPortion?.label ?? savedPortionDescription
    }

    private var quickMacrosNutrients: [String: Double] {
        var out: [String: Double] = [:]
        if let v = nonnegativeFoodNumber(caloriesText) { out["kcal"] = v }
        if let v = nonnegativeFoodNumber(proteinText) { out["protein"] = v }
        if let v = nonnegativeFoodNumber(carbsText) { out["carbs"] = v }
        if let v = nonnegativeFoodNumber(fatText) { out["fat"] = v }
        if let v = nonnegativeFoodNumber(fiberText) { out["fiber"] = v }
        return out
    }

    private var hasInvalidMacroNumbers: Bool {
        [caloriesText, proteinText, carbsText, fatText, fiberText].contains(where: isInvalidFoodNumber)
    }

    private var derivedCalories: Double? {
        let nutrients = quickMacrosNutrients
        guard let protein = nutrients["protein"], let carbs = nutrients["carbs"], let fat = nutrients["fat"]
        else { return nil }
        let calories = protein * 4 + carbs * 4 + fat * 9
        return calories.isFinite ? calories : nil
    }

    private var previewImpacts: [BudgetImpactPreview] {
        guard !selectedPersonID.isEmpty else { return [] }
        let editedID = editing?.food.id
        if mode == .search, let nutrition = catalogNutrition {
            var portions: [String: MacroRollup] = [:]
            if let amount = parsedAmount {
                portions[selectedPersonID] = nutrition.preview(
                    quantity: amount.value, unit: amount.unit, estimated: isEstimate)
            }
            if logForBoth, let other = otherPerson, let amount = secondAmount {
                portions[other.id] = nutrition.preview(
                    quantity: amount.value, unit: amount.unit, estimated: isEstimate)
            }
            return model.budgetImpacts(portionsByPerson: portions) { $0.id == editedID }
        }
        let portion: MacroRollup?
        if mode == .quickMacros {
            guard !hasInvalidMacroNumbers else { return [] }
            let nutrients = quickMacrosNutrients
            portion = nutrients.isEmpty ? nil : MacroRollup(manual: nutrients, isEstimate: isEstimate)
        } else if case .usdaFood(_, let unit, let kcal, let protein, let carbs, let fat) = selectedHit?.kind,
            let amount = parsedAmount, amount.unit == unit
        {
            let per100 = ["kcal": kcal, "protein": protein, "carbs": carbs, "fat": fat]
            portion = MacroRollup(
                manual: RecipeScaling.foodNutrients(per100.compactMapValues { $0 }, by: amount.value / 100),
                isEstimate: isEstimate)
        } else if case .manual(let nutrients) = selectedRecent?.source, !nutrients.isEmpty {
            let base = MacroRollup(manual: nutrients, isEstimate: selectedRecent?.isEstimate ?? false)
            if let original = selectedRecent?.lastAmount,
                let amount = parsedAmount, original.unit == amount.unit, original.value > 0
            {
                portion = base.scaled(by: amount.value / original.value)
            } else {
                portion = base
            }
        } else {
            portion = nil
        }
        guard let portion else { return [] }
        var portions = [selectedPersonID: portion]
        if logForBoth, let other = otherPerson {
            if selectedFdcID != nil, let primary = parsedAmount, let second = secondAmount {
                portions[other.id] = portion.scaled(by: second.value / primary.value)
            } else {
                portions[other.id] = portion.scaled(by: secondPersonScale)
            }
        }
        return model.budgetImpacts(portionsByPerson: portions) { $0.id == editedID }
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

                if editing == nil {
                    Section {
                        ChoiceStrip(
                            "Log mode",
                            selection: $mode,
                            options: [(.search, "Search & Recent"), (.quickMacros, "Quick Macros")]
                        )
                        shortcutBar
                    }
                }

                mealAndPeopleSection
                if editing != nil, let catalogSubject {
                    Section { FoodEditImpactDisclosure(subject: catalogSubject) }
                }

                if mode == .search {
                    searchAndRecentContent
                } else {
                    quickMacrosContent
                }

                let impacts = previewImpacts
                if !impacts.isEmpty {
                    Section {
                        LiveBudgetImpactStrip(impacts: impacts)
                    }
                }
            }
            .navigationTitle(editing == nil ? "Log food" : "Edit food")
            #if os(iOS)
                .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }.disabled(isSaving)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(editing == nil ? "Save" : "Update") {
                        Task { await save() }
                    }
                    .disabled(!canSave || isSaving)
                }
            }
            .interactiveDismissDisabled(isSaving)
            .sheet(item: $selectedRecipe) { recipe in
                NavigationStack {
                    RecipeQuickLogSheet(
                        recipe: recipe, day: model.day, initialSlot: selectedSlot,
                        targetMealID: selectedSlot == initialSlot ? initialMealID : nil,
                        initialPersonID: selectedPersonID, people: model.people, logForBoth: logForBoth,
                        candidates: model.openPreparations, showsCancelButton: true
                    ) {
                        dismiss()
                    }
                }
            }
            .sheet(isPresented: $showingNutritionEditor) {
                if let reference = catalogNutrition?.reference, let catalogSubject {
                    FoodIdentityEditorSheet(
                        reference: reference, subject: catalogSubject,
                        initialField: reference.key == .product ? "labelNutrition" : "product"
                    ) { catalogRevision += 1 }
                }
            }
            .task(id: catalogRequest) {
                let request = catalogRequest
                guard let subject = request.subject else { return }
                do {
                    let value = try await model.loadCatalogNutrition(for: subject)
                    guard !Task.isCancelled, request == catalogRequest else { return }
                    if let value { loadedCatalogNutrition = (request, value) }
                    catalogFailure = nil
                } catch {
                    guard !Task.isCancelled, request == catalogRequest else { return }
                    catalogFailure = (request, error.userMessage)
                }
            }
            .task(id: selectedFdcID) {
                guard let id = selectedFdcID,
                    editing != nil || selectedRecent != nil,
                    let row = try? await model.client.row(EntityCatalog[.usdaFood], id: String(id)),
                    !Task.isCancelled, selectedFdcID == id
                else { return }
                loadedUsdaBasis = (id, FoodIdentityPresentation.usdaBasis(row.raw))
            }
            .task(id: usualAmountRequest) {
                await applyUsualAmounts()
            }
            .task(id: SearchRequest(query: normalizedQuery, retry: searchRetry)) {
                await runSearch(normalizedQuery)
            }
            .task(id: "\(selectedSlot.rawValue)|\(selectedPersonID)") {
                guard editing == nil, !selectedPersonID.isEmpty else { return }
                await model.loadSuggestions(slot: selectedSlot, personID: selectedPersonID)
            }
            .task(id: selectedPersonID) {
                guard editing == nil, !selectedPersonID.isEmpty else { return }
                await model.loadRecentFoods(personID: selectedPersonID)
            }
            .onAppear {
                if focusSearch, editing == nil, mode == .search { searchFocused = true }
            }
        }
    }

    private var shortcutBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: CubbyTokens.Space.xs) {
                CubbyButton("Barcode", icon: .scanBarcode, role: .quiet) {
                    dismiss()
                    onOpenBarcode()
                }
                CubbyButton("Photo", icon: .camera, role: .quiet) {
                    dismiss()
                    onOpenPhoto()
                }
                CubbyButton("Voice", icon: .activity, role: .quiet) {
                    dismiss()
                    onOpenVoice()
                }
            }
        }
        .listRowInsets(
            EdgeInsets(top: 4, leading: CubbyTokens.Space.md, bottom: 4, trailing: CubbyTokens.Space.md))
    }

    private var mealAndPeopleSection: some View {
        Section("Meal & diner") {
            MealSlotPicker(selection: $selectedSlot)
                .disabled(editingEntryID != nil)
            if !model.people.isEmpty {
                DinerPicker(people: model.people, selection: $selectedPersonID)
            }
            if editing == nil, let other = otherPerson {
                Toggle("Also log for \(other.name)", isOn: $logForBoth)
                if logForBoth, usesMemberDrafts {
                    FoodPortionFields(
                        amountLabel: "\(other.name)'s amount", unitLabel: "\(other.name)'s unit",
                        draft: { memberDraft(for: other.id) },
                        setDraft: { memberDrafts[other.id] = $0 }, portionContext: portionContext
                    )
                    .disabled(!isCatalogReady)
                } else if logForBoth {
                    Picker("\(other.name)'s portion", selection: $secondPersonScale) {
                        Text("Same (1×)").tag(1.0)
                        Text("Three-quarters (0.75×)").tag(0.75)
                        Text("Half (0.5×)").tag(0.5)
                        Text("Larger (1.25×)").tag(1.25)
                    }
                }
            }
        }
    }

    // MARK: - Search & Recent

    @ViewBuilder private var searchAndRecentContent: some View {
        if let selectedHit {
            selectedItemSection(title: selectedHit.title, badge: selectedHit.badge, icon: selectedHit.icon) {
                self.selectedHit = nil
            }
        } else if let selectedRecent {
            selectedItemSection(
                title: selectedRecent.name, badge: selectedRecent.sourceLabel, icon: selectedRecent.icon
            ) {
                self.selectedRecent = nil
            }
        } else {
            Section("Find a food") {
                HStack(spacing: CubbyTokens.Space.xs) {
                    Image(.search).foregroundStyle(CubbyTokens.graphiteSecondary)
                    TextField("Search products, ingredients, recipes, USDA…", text: $query)
                        .focused($searchFocused)
                        .submitLabel(.search)
                        #if os(iOS)
                            .textInputAutocapitalization(.never)
                        #endif
                        .autocorrectionDisabled()
                    if !query.isEmpty {
                        Button {
                            query = ""
                        } label: {
                            Image(.clear).foregroundStyle(CubbyTokens.graphiteSecondary)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Clear search")
                    }
                }
                if !normalizedQuery.isEmpty {
                    if completedSearch != normalizedQuery {
                        LoadingIndicator(label: "Searching foods")
                    } else if let searchError {
                        Text(searchError).font(.callout).foregroundStyle(CubbyTokens.destructive)
                        Button("Retry food search") {
                            completedSearch = nil
                            searchRetry += 1
                        }
                    } else if searchHits.isEmpty {
                        Text("No matches found. Switch to Quick Macros to enter directly.")
                            .font(.callout)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    } else {
                        ForEach(searchHits) { hit in
                            Button {
                                pickSearchHit(hit)
                            } label: {
                                HStack(spacing: CubbyTokens.Space.sm) {
                                    Image(hit.icon)
                                        .foregroundStyle(CubbyTokens.interaction)
                                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                                        Text(hit.title)
                                            .font(.subheadline.weight(.medium))
                                            .foregroundStyle(CubbyTokens.foreground)
                                        if let subtitle = hit.subtitle, !subtitle.isEmpty {
                                            Text(subtitle)
                                                .font(.caption)
                                                .foregroundStyle(CubbyTokens.graphiteSecondary)
                                        }
                                    }
                                    Spacer()
                                    StatusPill(text: hit.badge, tone: .neutral)
                                }
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            }

            if normalizedQuery.isEmpty {
                if suggestionsMatchSelection, let failure = model.suggestionsError {
                    Section {
                        InlineLoadFailure(message: "Couldn’t load suggestions. " + failure) {
                            await model.loadSuggestions(slot: selectedSlot, personID: selectedPersonID)
                        }
                    }
                }
                suggestionsContent
            }

            if normalizedQuery.isEmpty, !model.recentFoods.isEmpty,
                !hasSuggestions
            {
                Section("Recent & frequent") {
                    ForEach(model.recentFoods.prefix(15)) { item in
                        HStack(spacing: CubbyTokens.Space.sm) {
                            Button {
                                pickRecentFood(item)
                            } label: {
                                HStack(spacing: CubbyTokens.Space.sm) {
                                    Image(item.icon)
                                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                                        Text(item.name)
                                            .font(.subheadline.weight(.medium))
                                            .foregroundStyle(CubbyTokens.foreground)
                                        let amount =
                                            if case .manual = item.source,
                                                item.lastEaterID == selectedPersonID
                                            {
                                                "\(item.sourceLabel) · \(item.amountLabel)"
                                            } else {
                                                item.sourceLabel
                                            }
                                        Text("\(amount) · logged \(item.count)×")
                                            .font(.caption)
                                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                                    }
                                    Spacer()
                                }
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)

                            Button {
                                if logForBoth || (item.fdcID != nil && item.lastEaterID != selectedPersonID) {
                                    pickRecentFood(item)
                                } else {
                                    Task { await quickAddRecent(item) }
                                }
                            } label: {
                                Image(.add)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(CubbyTokens.interaction)
                                    .frame(minWidth: 36, minHeight: 36)
                            }
                            .buttonStyle(.plain)
                            .disabled(isSaving)
                            .accessibilityLabel("Quick log \(item.name)")
                        }
                    }
                }
            }
        }
    }

    private func selectedItemSection(
        title: String, badge: String, icon: CubbyIcon, onClear: @escaping () -> Void
    ) -> some View {
        Section("Portion") {
            HStack(spacing: CubbyTokens.Space.sm) {
                Image(icon).foregroundStyle(CubbyTokens.interaction)
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Text(title).font(.cubbyTitle)
                    Text(badge).font(.caption).foregroundStyle(CubbyTokens.graphiteSecondary)
                }
                Spacer()
                if editing == nil {
                    Button("Change", action: onClear)
                        .font(.caption.weight(.medium))
                }
            }

            FoodPortionFields(
                amountLabel: "Amount", unitLabel: "Unit",
                draft: { primaryAmountDraft }, setDraft: setPrimaryAmount, portionContext: portionContext
            )
            .disabled(!isCatalogReady)

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: CubbyTokens.Space.xs) {
                    ForEach(
                        portionContext.serving != nil
                            ? ["50", "100", "150", "200", "1", "2"] : ["50", "100", "150", "200"], id: \.self
                    ) { preset in
                        CubbyButton(
                            ["1", "2"].contains(preset)
                                ? "\(preset) \(preset == "1" ? "serving" : "servings")"
                                : "\(preset) \(portionContext.basisUnit)", role: .quiet
                        ) {
                            let unit =
                                (preset == "1" || preset == "2")
                                ? "serving"
                                : portionContext.basisUnit
                            setPrimaryAmount(.init(valueText: preset, unit: .custom(unit)))
                        }
                    }
                }
            }
            .disabled(!isCatalogReady)

            let source =
                catalogNutrition?.ingredientComparison == nil
                ? editing?.food.sourceLabel ?? catalogNutrition?.source ?? selectedSourceLabel
                : catalogNutrition?.source
            if let source {
                LabeledContent("Nutrition source", value: source)
            }
            if let nutrition = catalogNutrition, !nutrition.facts.isEmpty {
                Text(nutrition.facts.joined(separator: " · "))
                    .font(.footnote).foregroundStyle(.secondary)
            }
            if let value = usdaServingAmount, let unit = selectedUsdaUnit {
                LabeledContent("1 USDA serving", value: ValueFormat.amount(unit: unit, value: value))
            }
            if let description = savedPortionDescription, let amount = parsedAmount {
                LabeledContent(
                    description, value: ValueFormat.amount(unit: amount.unit, value: amount.value))
            }
            if let catalogFailure, catalogFailure.request == catalogRequest {
                Text(catalogFailure.message).font(.footnote).foregroundStyle(CubbyTokens.destructive)
                Button("Retry nutrition lookup") { catalogRevision += 1 }
            } else if !isCatalogReady {
                LoadingIndicator(label: "Loading food nutrition")
            }
            nutritionMappingNotice
            Toggle("Rough estimate", isOn: $isEstimate)
            if let nutrition = catalogNutrition, let comparison = nutrition.ingredientComparison,
                let stored = parsedAmount
            {
                let amount = nutrition.amountOnBasis(DiaryAmount(value: stored.value, unit: stored.unit))
                if let portionComparison = comparison.comparison(for: amount.unit) {
                    DisclosureGroup("Nutrition preview") {
                        IngredientNutritionFacts(
                            comparison: portionComparison, quantity: amount.value, estimated: isEstimate
                        )
                        .padding(.top, CubbyTokens.Space.xs)
                    }
                } else {
                    Text(
                        "Nutrition preview is available in \(comparison.unitLabel) or a verified package serving."
                    )
                    .font(.footnote).foregroundStyle(.secondary)
                }
            }
        }
    }

    private func setPrimaryAmount(_ draft: MemberAmountDraft) {
        if usesMemberDrafts {
            memberDrafts[selectedPersonID] = draft
        } else {
            amountValueText = draft.valueText
            savedPortionDescription = nil
            switch draft.unit {
            case .custom(let unit):
                amountUnit = unit
                namedPortion = nil
            case .named(let option):
                namedPortion = option
            }
        }
    }

    private var selectedSourceLabel: String? {
        if case .usdaFood = selectedHit?.kind { return "USDA" }
        if selectedRecent?.fdcID != nil { return "USDA" }
        if case .manual = selectedRecent?.source { return "Manual" }
        return nil
    }

    private struct CatalogRequest: Equatable {
        let subject: DiaryHistorySubjectInput?
        let revision: Int
    }

    private var catalogRequest: CatalogRequest {
        CatalogRequest(subject: catalogSubject, revision: catalogRevision)
    }

    private var catalogNutrition: CatalogFoodNutrition? {
        guard let loadedCatalogNutrition, loadedCatalogNutrition.request == catalogRequest else {
            return nil
        }
        return loadedCatalogNutrition.nutrition
    }

    @ViewBuilder private var nutritionMappingNotice: some View {
        if let nutrition = catalogNutrition {
            if !nutrition.hasCalories {
                NutritionWarningLine(
                    message: "Calories are unavailable for this food. You can still log the amount.")
                Button("Review nutrition and serving mapping") { showingNutritionEditor = true }
            } else if let comparison = nutrition.ingredientComparison,
                ["serving", "servings"].contains(
                    (parsedAmount?.unit ?? "").lowercased()),
                comparison.comparison(for: "serving") == nil
            {
                NutritionWarningLine(
                    message:
                        "Package serving sizes are unavailable. Log a weight or review the serving mappings.")
                Button("Review serving mappings") { showingNutritionEditor = true }
            } else if nutrition.ingredientComparison == nil, nutrition.servingWeight == nil,
                parsedAmount?.unit == "serving",
                nutrition.basis?.localizedCaseInsensitiveContains("100 g") == true
            {
                NutritionWarningLine(message: "This serving may need a weight mapping to calculate calories.")
                Button("Review serving mapping") { showingNutritionEditor = true }
            }
        } else if case .usdaFood(_, _, nil, _, _, _) = selectedHit?.kind {
            NutritionWarningLine(
                message: "USDA has no calorie value for this food. You can still log the amount.")
        }
    }

    // MARK: - Personalized suggestions

    private var suggestionsMatchSelection: Bool {
        model.suggestionsKey == "\(selectedPersonID)|\(selectedSlot.wireMealType ?? "")|\(model.day)"
    }

    private var hasSuggestions: Bool {
        suggestionsMatchSelection
            && (!model.suggestionFoods.isEmpty || !model.suggestionCombinations.isEmpty
                || !model.suggestionRecipes.isEmpty)
    }

    @ViewBuilder private var suggestionsContent: some View {
        if suggestionsMatchSelection {
            if !model.suggestionRecipes.isEmpty {
                Section("Recent recipes") {
                    ForEach(RecipeSuggestionFamily.group(model.suggestionRecipes)) { family in
                        if family.recipes.count > 1 {
                            DisclosureGroup {
                                ForEach(family.recipes, id: \.recipeId) { recipe in
                                    recipeSuggestionButton(recipe)
                                }
                            } label: {
                                Label(family.title, icon: .recipe)
                            }
                        } else if let recipe = family.recipes.first {
                            recipeSuggestionButton(recipe)
                        }
                    }
                }
            }
            if !model.suggestionCombinations.isEmpty {
                Section {
                    ForEach(model.suggestionCombinations.prefix(4)) { combination in
                        Button {
                            dismiss()
                            onOpenCombination(combination, selectedSlot)
                        } label: {
                            combinationRow(combination)
                        }
                        .buttonStyle(.plain)
                        .accessibilityHint("Review amounts, then log these foods together")
                    }
                } header: {
                    Text("Usual \(selectedSlot.title.lowercased()) combinations")
                }
            }
            if !model.suggestionFoods.isEmpty {
                Section {
                    ForEach(model.suggestionFoods) { item in
                        suggestionRow(item)
                    }
                } header: {
                    Text("Suggested for \(selectedSlot.title.lowercased())")
                } footer: {
                    Text("Ranked by what \(selectedPersonName) logs here most; + uses the usual portion.")
                }
            }
        }
    }

    private func recipeSuggestionButton(_ recipe: DiaryRecipeSuggestion) -> some View {
        Button {
            searchFocused = false
            selectedRecipe = .init(id: recipe.recipeId, name: recipe.name, suggestion: recipe)
        } label: {
            recipeSuggestionRow(recipe)
        }
        .buttonStyle(.plain)
    }

    private func recipeSuggestionRow(_ recipe: DiaryRecipeSuggestion) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
            Image(.recipe).foregroundStyle(CubbyTokens.interaction).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text(recipe.name).font(.subheadline.weight(.medium))
                if let kcal = recipe.kcalPerServing {
                    let range = MeasuredBounds(lower: kcal, upper: recipe.kcalPerServingUpper)
                    Text("\(MeasuredText.figure(range, style: .calories)) kcal / serving")
                        .font(.caption).foregroundStyle(.secondary)
                }
                if let amount = recipe.usualAmount {
                    Text("Usual portion: \(ValueFormat.amount(unit: amount.unit, value: amount.value))")
                        .font(.caption).foregroundStyle(.secondary)
                }
                let preparations = recipe.openCooks
                if let prep = preparations.first {
                    let caption =
                        preparations.count == 1
                        ? "Leftovers · "
                            + FoodIdentityPresentation.leftovers(
                                cookedOn: prep.cookedOn.rawValue, grams: prep.gramsLeft,
                                servings: prep.servingsLeft)
                        : "\(preparations.count) cooks with leftovers"
                    HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                        Image(.history).accessibilityHidden(true)
                        Text(caption)
                    }
                    .font(.caption).foregroundStyle(CubbyTokens.positive)
                }
            }
            Spacer(minLength: 0)
        }
        .frame(minHeight: CubbyTokens.touchTarget, alignment: .leading)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    private var selectedPersonName: String {
        model.people.first(where: { $0.id == selectedPersonID })?.name ?? "this person"
    }

    private func combinationRow(_ combination: DiaryCombinationItem) -> some View {
        HStack(spacing: CubbyTokens.Space.sm) {
            ZStack {
                ForEach(Array(combination.drafts.prefix(3).enumerated()), id: \.element.id) { index, draft in
                    MediaCover(
                        url: model.mark(for: draft.markKey)?.imageURL, size: 26, symbol: draft.icon,
                        emoji: model.mark(for: draft.markKey)?.emoji, contentMode: .fill
                    )
                    .offset(x: CGFloat(index) * 9, y: CGFloat(index) * 3)
                }
            }
            .frame(width: 46, height: 34, alignment: .topLeading)
            .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text(combination.name)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(CubbyTokens.foreground)
                    .lineLimit(2)
                Text("\(combination.drafts.count) foods · \(combination.timesLogged)× together")
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
            Spacer(minLength: CubbyTokens.Space.xs)
            Image(.chevronRight)
                .font(.caption2.weight(.semibold))
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .accessibilityHidden(true)
        }
        .contentShape(Rectangle())
    }

    private func suggestionRow(_ item: DiaryFoodSuggestionItem) -> some View {
        let recent = recentFood(from: item)
        return HStack(spacing: CubbyTokens.Space.sm) {
            Button {
                pickRecentFood(recent)
            } label: {
                HStack(spacing: CubbyTokens.Space.sm) {
                    MediaCover(
                        url: model.mark(for: item.draft.markKey)?.imageURL, size: 32, symbol: item.draft.icon,
                        emoji: model.mark(for: item.draft.markKey)?.emoji, contentMode: .fill
                    )
                    .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        Text(item.name)
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(CubbyTokens.foreground)
                        WrappingFactsLayout(spacing: CubbyTokens.Space.xs) {
                            let detail =
                                if case .manual = recent.source {
                                    "\(recent.sourceLabel) · \(item.detail)"
                                } else {
                                    item.detail
                                }
                            Text(detail)
                                .font(.caption)
                                .foregroundStyle(CubbyTokens.graphiteSecondary)
                            if item.onHand == true {
                                StatusPill(text: "On hand", tone: .positive, symbol: .pantry)
                            } else if item.onHand == false {
                                StatusPill(text: "Out", tone: .neutral)
                            }
                        }
                        if let facts = model.suggestionNutritionFacts[item.key], !facts.isEmpty {
                            Text(facts).font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    Spacer(minLength: 0)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint("Choose a portion")

            Button {
                if logForBoth || (recent.fdcID != nil && recent.lastEaterID != selectedPersonID) {
                    pickRecentFood(recent)
                } else {
                    Task { await quickAddRecent(recent) }
                }
            } label: {
                Image(.add)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(CubbyTokens.interaction)
                    .frame(minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(isSaving)
            .accessibilityLabel(
                recent.source.historySubject != nil
                    ? "Log \(item.name)"
                    : item.usualAmount.map { "Log \(item.name), \($0.label)" } ?? "Log \(item.name)")
        }
    }

    private func recentFood(from item: DiaryFoodSuggestionItem) -> RecentFrequentFood {
        let amount = item.draft.amount
        let description = item.draft.portionDescription
        return RecentFrequentFood(
            id: item.key, name: item.name, source: item.draft.source, fdcID: item.draft.fdcID,
            portionDescription: description,
            lastAmount: amount.map { ($0.value, $0.unit) }, lastEaterID: item.draft.personID,
            count: item.timesLogged, lastDate: item.lastLoggedOn, isEstimate: item.draft.isEstimate)
    }

    // MARK: - Quick Macros

    private var quickMacrosContent: some View {
        Section("Calories & macros") {
            TextField("Name (e.g. Protein shake, Restaurant bowl)", text: $manualName)
            macroField(.calories, title: "Calories (kcal)", text: $caloriesText)
            macroField(.protein, title: "Protein (g)", text: $proteinText)
            macroField(.carbs, title: "Carbs (g)", text: $carbsText)
            macroField(.fat, title: "Fat (g)", text: $fatText)
            macroField(.fiber, title: "Fiber (g, optional)", text: $fiberText)

            if hasInvalidMacroNumbers {
                NutritionWarningLine(
                    message: "Enter finite, nonnegative nutrient values or leave the fields blank.")
            }
            LabeledContent("Nutrition source", value: "Manual")
            if caloriesText.isEmpty, let computed = derivedCalories {
                Button("Fill calories from macros (\(NutritionFormat.kcal(computed)) kcal)") {
                    caloriesText = String(
                        format: "%.0f", locale: Locale(identifier: "en_US_POSIX"), computed.rounded())
                }
                .font(.caption.weight(.medium))
            }

            HStack(spacing: CubbyTokens.Space.sm) {
                TextField("Serving (optional)", text: $amountValueText)
                    #if os(iOS)
                        .keyboardType(.decimalPad)
                    #endif
                TextField("Unit", text: $amountUnit)
                    #if os(iOS)
                        .textInputAutocapitalization(.never)
                    #endif
            }
            Toggle("Rough estimate", isOn: $isEstimate)
        }
    }

    private func macroField(_ nutrient: DiaryNutrient, title: String, text: Binding<String>) -> some View {
        LabeledContent {
            TextField("0", text: text)
                .multilineTextAlignment(.trailing)
                #if os(iOS)
                    .keyboardType(.decimalPad)
                #endif
                .frame(maxWidth: 110)
        } label: {
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                NutritionMetricIcon(icon: nutrient.icon)
                Text(title)
            }
        }
    }

    // MARK: - Actions

    private var canSave: Bool {
        guard !selectedPersonID.isEmpty else { return false }
        if mode == .quickMacros {
            return !hasInvalidMacroNumbers && !quickMacrosNutrients.isEmpty
        }
        if selectedHit != nil || selectedRecent != nil {
            if !isCatalogReady { return false }
            if usesMemberDrafts, catalogSubject != nil, resolvedUsualRequest != usualAmountRequest {
                return false
            }
            if logForBoth, usesMemberDrafts, otherPerson != nil, secondAmount == nil { return false }
            if let selectedUsdaUnit { return parsedAmount?.unit == selectedUsdaUnit }
            if case .manual = selectedRecent?.source { return true }
            return parsedAmount != nil
        }
        return false
    }

    private struct SearchRequest: Equatable {
        let query: String
        let retry: Int
    }

    private var normalizedQuery: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }

    private func runSearch(_ requestedQuery: String) async {
        guard requestedQuery == normalizedQuery else { return }
        completedSearch = nil
        searchHits = []
        searchError = nil
        guard !requestedQuery.isEmpty else { return }
        do {
            try await Task.sleep(for: .milliseconds(220))
            let hits = try await model.searchFoods(requestedQuery)
            guard !Task.isCancelled, requestedQuery == normalizedQuery else { return }
            searchHits = hits
        } catch {
            guard !Task.isCancelled, requestedQuery == normalizedQuery else { return }
            searchError = error.userMessage
        }
        completedSearch = requestedQuery
    }

    private func pickSearchHit(_ hit: NutritionDiaryModel.FoodSearchHit) {
        errorMessage = nil
        searchFocused = false
        if case .recipe(let recipeID) = hit.kind {
            let suggestion =
                suggestionsMatchSelection
                ? model.suggestionRecipes.first { $0.recipeId == recipeID } : nil
            selectedRecipe = .init(id: recipeID, name: hit.title, suggestion: suggestion)
            return
        }
        selectedHit = hit
        selectedRecent = nil
        isEstimate = false
        amountValueText = "100"
        amountUnit = selectedUsdaUnit ?? "g"
        savedPortionDescription = nil
        memberDrafts = [:]
        namedPortion = nil
    }

    private func pickRecentFood(_ item: RecentFrequentFood) {
        errorMessage = nil
        searchFocused = false
        selectedRecent = item
        selectedHit = nil
        if let amount = item.draft(for: selectedPersonID).amount {
            amountValueText = amount.editingText
            amountUnit = amount.unit
        } else {
            amountValueText = ""
            amountUnit = selectedUsdaUnit ?? "serving"
        }
        memberDrafts = [:]
        namedPortion = nil
        savedPortionDescription = item.portionDescription
        isEstimate = item.isEstimate
    }

    private func quickAddRecent(_ item: RecentFrequentFood) async {
        guard !isSaving, !selectedPersonID.isEmpty else { return }
        errorMessage = nil
        isSaving = true
        defer { isSaving = false }
        do {
            let personID = selectedPersonID
            let slot = selectedSlot
            var draft = item.draft(for: personID)
            if let subject = item.source.historySubject {
                let request = FoodPortionHistoryRequest(subject: subject, personIDs: [personID], slot: slot)
                draft.amount = await request.defaultAmount(for: personID, using: model)
            }
            let amount = draft.amount.map { (value: $0.value, unit: $0.unit) }
            try await model.saveFoodDraft(
                draft, slot: slot, existingMealID: slot == initialSlot ? initialMealID : nil,
                assignments: [(personID, amount, 1)])
            dismiss()
        } catch {
            errorMessage = error.userMessage
        }
    }

    private var catalogSubject: DiaryHistorySubjectInput? {
        switch selectedHit?.kind {
        case .product(let id): return .product(.init(productId: ProductCode(rawValue: id)))
        case .ingredient(let id): return .ingredient(.init(ingredientId: id))
        default: break
        }
        switch selectedRecent?.source {
        case .product(let id): return .product(.init(productId: ProductCode(rawValue: id)))
        case .ingredient(let id): return .ingredient(.init(ingredientId: id))
        case .manual, nil: return nil
        }
    }

    private var usualAmountRequest: FoodPortionHistoryRequest? {
        guard editing == nil, mode == .search, let catalogSubject, !selectedPersonID.isEmpty else {
            return nil
        }
        return .init(
            subject: catalogSubject,
            personIDs: Set(model.people.map(\.id)).union([selectedPersonID]).sorted(),
            slot: selectedSlot)
    }

    private var secondAmount: (value: Double, unit: String)? {
        guard let other = otherPerson else { return nil }
        return parsedAmount(memberDraft(for: other.id))
    }

    private func applyUsualAmounts() async {
        guard let request = usualAmountRequest else { return }
        let defaults = await request.fetch(using: model.client)
        guard !Task.isCancelled, request == usualAmountRequest else { return }
        if let defaults { usualAmounts = (request, defaults) }
        resolvedUsualRequest = request
    }

    private func buildAssignments(baseAmount: (value: Double, unit: String)?)
        -> [(personID: String, amount: (value: Double, unit: String)?, scale: Double)]
    {
        var list: [(String, (value: Double, unit: String)?, Double)] = [
            (selectedPersonID, baseAmount, 1.0)
        ]
        if editing == nil, logForBoth, let other = otherPerson {
            if usesMemberDrafts, let secondAmount {
                list.append((other.id, secondAmount, 1))
            } else {
                let scaledAmount = baseAmount.map {
                    let value = $0.value * secondPersonScale
                    return (
                        value: max(0.01, (value * 10).rounded() / 10),
                        unit: $0.unit
                    )
                }
                list.append((other.id, scaledAmount, secondPersonScale))
            }
        }
        return list
    }

    private func saveUsdaDraft(_ template: DiaryLogDraft) async throws {
        let entries = try buildAssignments(baseAmount: parsedAmount).flatMap { assignment in
            var draft = template
            if !usesMemberDrafts {
                draft.portionDescription = portionDescription
            } else if case .named(let option) = memberDraft(for: assignment.personID).unit {
                draft.portionDescription = option.label
            } else {
                draft.portionDescription =
                    memberDrafts[assignment.personID] == nil
                        && selectedRecent?.lastEaterID == assignment.personID
                    ? selectedRecent?.portionDescription : nil
            }
            return try draft.entries(for: [assignment], editingID: editingEntryID)
        }
        try await model.saveBatch(
            entries, slot: selectedSlot, mealID: selectedSlot == initialSlot ? initialMealID : nil,
            logged: editingEntryID == nil)
    }

    private func save() async {
        guard !isSaving, canSave else { return }
        errorMessage = nil
        isSaving = true
        defer { isSaving = false }
        do {
            if mode == .quickMacros {
                let name = manualName.trimmingCharacters(in: .whitespacesAndNewlines)
                let resolvedName = name.isEmpty ? "Quick macros" : name
                try await model.saveFoodEntries(
                    slot: selectedSlot, existingMealID: selectedSlot == initialSlot ? initialMealID : nil,
                    editingID: editingEntryID,
                    sourceKind: "manual", manualName: resolvedName,
                    manualNutrients: quickMacrosNutrients,
                    assignments: buildAssignments(baseAmount: parsedAmount),
                    isEstimate: isEstimate)
                dismiss()
                return
            }

            if let hit = selectedHit {
                switch hit.kind {
                case .product(let id):
                    try await model.saveFoodEntries(
                        slot: selectedSlot, existingMealID: selectedSlot == initialSlot ? initialMealID : nil,
                        editingID: editingEntryID,
                        sourceKind: "product", productID: id,
                        assignments: buildAssignments(baseAmount: parsedAmount),
                        isEstimate: isEstimate)
                case .ingredient(let id):
                    try await model.saveFoodEntries(
                        slot: selectedSlot, existingMealID: selectedSlot == initialSlot ? initialMealID : nil,
                        editingID: editingEntryID,
                        sourceKind: "ingredient", ingredientID: id,
                        assignments: buildAssignments(baseAmount: parsedAmount),
                        isEstimate: isEstimate)
                case .usdaFood(let fdcID, _, _, _, _, _):
                    let draft = DiaryLogDraft(
                        id: hit.id, name: hit.title, source: .manual(nutrients: [:]),
                        personID: selectedPersonID, amount: nil,
                        isEstimate: isEstimate, fdcID: fdcID)
                    try await saveUsdaDraft(draft)
                case .recipe:
                    break
                }
                dismiss()
                return
            }

            if let recent = selectedRecent {
                var draft = recent.draft(for: selectedPersonID)
                draft.isEstimate = isEstimate
                if draft.fdcID != nil {
                    try await saveUsdaDraft(draft)
                } else {
                    try await model.saveFoodDraft(
                        draft, slot: selectedSlot,
                        existingMealID: selectedSlot == initialSlot ? initialMealID : nil,
                        assignments: buildAssignments(baseAmount: parsedAmount))
                }
                dismiss()
            }
        } catch {
            errorMessage = error.userMessage
        }
    }
}
