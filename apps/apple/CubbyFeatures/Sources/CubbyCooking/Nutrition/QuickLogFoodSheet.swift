import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// Shared live budget impact preview rendered across Quick Log, Barcode, Photo/Voice,
/// and Shared Portions sheets so diners immediately see how a log affects one or both budgets.
struct BothBudgetsImpactCard: View {
    let impacts: [BudgetImpactPreview]

    var body: some View {
        if !impacts.isEmpty {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                Text(impacts.count > 1 ? "Both budgets after saving" : "Budget after saving")
                    .cubbyEyebrow()
                ForEach(impacts) { item in
                    HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(item.personName)
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(CubbyTokens.foreground)
                            Text("\(item.isReplacing ? "Portion" : "Adds") \(portionText(item))")
                                .font(.caption.monospacedDigit())
                                .foregroundStyle(CubbyTokens.graphiteSecondary)
                        }
                        Spacer(minLength: CubbyTokens.Space.sm)
                        VStack(alignment: .trailing, spacing: 2) {
                            let calories = item.goalProgress(.calories)
                            Text(
                                calories?.label(style: .calories)
                                    ?? "\(item.resulting.label(.calories)) total"
                            )
                            .font(.subheadline.weight(.semibold).monospacedDigit())
                            .foregroundStyle(
                                calories?.isOver == true ? CubbyTokens.urgency : CubbyTokens.foreground)
                            if let protein = item.goalProgress(.protein) {
                                Text("Protein: \(protein.label(style: .grams))")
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

    private func portionText(_ item: BudgetImpactPreview) -> String {
        "\(item.portion.label(.calories)) · P \(item.portion.label(.protein))"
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
    let initialMode: Mode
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
    @State private var isSearching = false
    @State private var selectedHit: NutritionDiaryModel.FoodSearchHit?
    @State private var selectedRecent: RecentFrequentFood?
    @State private var selectedRecipe: RecipeQuickLogSheet.Recipe?
    @State private var loadedCatalogNutrition: (request: CatalogRequest, nutrition: CatalogFoodNutrition)?
    @State private var showingNutritionEditor = false
    @State private var catalogRevision = 0
    private struct MemberAmountDraft: Equatable {
        var valueText: String
        var unit: String
        var edited: Bool
    }

    @State private var memberDrafts: [String: MemberAmountDraft] = [:]
    @State private var amountValueText = "100"
    @State private var amountUnit = "g"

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

    private static let commonUnits = ["g", "oz", "serving", "each", "cup", "tbsp", "ml", "slice"]

    /// Common units plus a usual portion's own unit (a patty, a packet) so it stays selectable.
    private var usesMemberDrafts: Bool {
        editing == nil && mode == .search && catalogSubject != nil && !selectedPersonID.isEmpty
    }

    private func draftValueText(for personID: String) -> String {
        memberDrafts[personID]?.valueText ?? ""
    }

    private func draftUnit(for personID: String) -> String {
        memberDrafts[personID]?.unit ?? amountUnit
    }

    private func setMemberDraft(personID: String, valueText: String? = nil, unit: String? = nil, edited: Bool)
    {
        let current =
            memberDrafts[personID]
            ?? MemberAmountDraft(
                valueText: "", unit: amountUnit, edited: false
            )
        let next = MemberAmountDraft(
            valueText: valueText ?? current.valueText,
            unit: unit ?? current.unit,
            edited: edited || current.edited
        )
        memberDrafts[personID] = next
    }

    private func parsedDraftAmount(for personID: String) -> (value: Double, unit: String)? {
        guard let draft = memberDrafts[personID] else { return nil }
        let text = draft.valueText.trimmingCharacters(in: .whitespaces)
        guard let value = Double(text), value.isFinite, value > 0 else { return nil }
        let unit = draft.unit.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !unit.isEmpty else { return nil }
        return (value, unit)
    }

    private var unitOptions: [String] {
        if let selectedUsdaUnit {
            return selectedHit?.usdaServingAmount == nil ? [selectedUsdaUnit] : [selectedUsdaUnit, "serving"]
        }
        let activeUnit = usesMemberDrafts ? draftUnit(for: selectedPersonID) : amountUnit
        return Self.commonUnits.contains(activeUnit) || activeUnit.isEmpty
            ? Self.commonUnits : [activeUnit] + Self.commonUnits
    }

    private var selectedUsdaUnit: String? {
        if case .usdaFood(_, let unit, _, _, _, _) = selectedHit?.kind { return unit }
        if selectedRecent?.fdcID != nil { return selectedRecent?.lastAmount?.unit }
        return nil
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
        self.initialMode = initialMode
        self.initialSlot = initialSlot
        self.initialMealID = initialMealID
        self.editing = editing
        self.onOpenBarcode = onOpenBarcode
        self.onOpenPhoto = onOpenPhoto
        self.onOpenVoice = onOpenVoice
        self.onOpenCombination = onOpenCombination
        self.focusSearch = focusSearch

        let startMode: Mode
        if let editing {
            if case .manual(let food) = editing.food,
                (food.nutritionProvenance.valueIfPresent ?? nil)?.source != .usda
            {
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
                _amountValueText = State(initialValue: Self.quantityText(amt.value))  // state-init-ok
                _amountUnit = State(initialValue: amt.unit)  // state-init-ok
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
                if let usda = (m.nutritionProvenance.valueIfPresent ?? nil)?.usda,
                    let amount = m.amount, amount.value > 0
                {
                    let fdcID = usda.fdcId
                    let per100 = 100 / amount.value
                    _selectedHit = State(
                        initialValue: .init(  // state-init-ok
                            id: "usda:\(fdcID)", title: m.name, subtitle: usda.dataTypeLabel,
                            kind: .usdaFood(
                                fdcID: fdcID, basisUnit: amount.unit,
                                kcalPer100: m.nutrients["kcal"].map { $0 * per100 },
                                proteinPer100: m.nutrients["protein"].map { $0 * per100 },
                                carbsPer100: m.nutrients["carbs"].map { $0 * per100 },
                                fatPer100: m.nutrients["fat"].map { $0 * per100 })))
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

    private var editingEntryID: String? {
        guard let editing else { return nil }
        switch editing.food {
        case .product(let p): return p.id
        case .ingredient(let i): return i.id
        case .manual(let m): return m.id
        case .recipe, .unrecognized: return nil
        }
    }

    private var parsedAmount: (value: Double, unit: String)? {
        if usesMemberDrafts {
            return parsedDraftAmount(for: selectedPersonID)
        }
        guard let value = Double(amountValueText.trimmingCharacters(in: .whitespaces)), value.isFinite,
            value > 0
        else {
            return nil
        }
        let unit = amountUnit.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !unit.isEmpty else { return nil }
        // USDA snapshots store the resolved mass or volume. Preview and save use the same amount.
        if unit == "serving", let basis = selectedUsdaUnit, let size = selectedHit?.usdaServingAmount {
            let resolved = RecipeScaling.servingAmount(size, unit: basis, count: value)
            return resolved.isFinite && resolved > 0 ? (resolved, basis) : nil
        }
        return (value, unit)
    }

    private var quickMacrosNutrients: [String: Double] {
        var out: [String: Double] = [:]
        if let v = Double(caloriesText.trimmingCharacters(in: .whitespaces)), v >= 0 { out["kcal"] = v }
        if let v = Double(proteinText.trimmingCharacters(in: .whitespaces)), v >= 0 { out["protein"] = v }
        if let v = Double(carbsText.trimmingCharacters(in: .whitespaces)), v >= 0 { out["carbs"] = v }
        if let v = Double(fatText.trimmingCharacters(in: .whitespaces)), v >= 0 { out["fat"] = v }
        if let v = Double(fiberText.trimmingCharacters(in: .whitespaces)), v >= 0 { out["fiber"] = v }
        return out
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
            let nutrients = quickMacrosNutrients
            portion = nutrients.isEmpty ? nil : MacroRollup(manual: nutrients)
        } else if case .usdaFood(_, let unit, let kcal, let protein, let carbs, let fat) = selectedHit?.kind,
            let amount = parsedAmount, amount.unit == unit
        {
            let per100 = ["kcal": kcal, "protein": protein, "carbs": carbs, "fat": fat]
            portion = MacroRollup(
                manual: RecipeScaling.foodNutrients(per100.compactMapValues { $0 }, by: amount.value / 100))
        } else if case .manual(let nutrients) = selectedRecent?.source, !nutrients.isEmpty {
            let base = MacroRollup(manual: nutrients, isEstimate: selectedRecent?.isEstimate ?? false)
            if selectedRecent?.fdcID != nil, let original = selectedRecent?.lastAmount,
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
            portions[other.id] = portion.scaled(by: secondPersonScale)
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
                        BothBudgetsImpactCard(impacts: impacts)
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
                loadedCatalogNutrition = nil
                guard let subject = request.subject,
                    let value = await model.catalogNutrition(for: subject),
                    !Task.isCancelled, request == catalogRequest
                else { return }
                loadedCatalogNutrition = (request, value)
            }
            .task(id: usualAmountRequest) {
                await applyUsualAmounts()
            }
            .task(id: query) {
                await runSearch()
            }
            .task(id: "\(selectedSlot.rawValue)|\(selectedPersonID)") {
                guard editing == nil, !selectedPersonID.isEmpty else { return }
                await model.loadSuggestions(slot: selectedSlot, personID: selectedPersonID)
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
            Picker("Meal", selection: $selectedSlot) {
                ForEach(DiaryMealSlot.allCases.filter { $0 != .unslotted }) { slot in
                    Label(slot.title, icon: slot.icon).tag(slot)
                }
            }
            .disabled(editingEntryID != nil)
            if !model.people.isEmpty {
                Picker("For", selection: $selectedPersonID) {
                    ForEach(model.people) { person in
                        Text(person.name).tag(person.id)
                    }
                }
            }
            if editing == nil, let other = otherPerson {
                Toggle("Also log for \(other.name)", isOn: $logForBoth)
                if logForBoth, mode == .search, catalogSubject != nil {
                    TextField(
                        "\(other.name)'s amount",
                        text: Binding(
                            get: { memberDrafts[other.id]?.valueText ?? "" },
                            set: { setMemberDraft(personID: other.id, valueText: $0, edited: true) }
                        )
                    )
                    #if os(iOS)
                        .keyboardType(.decimalPad)
                    #endif
                    let otherUnit = memberDrafts[other.id]?.unit ?? "g"
                    Picker(
                        "\(other.name)'s unit",
                        selection: Binding(
                            get: { otherUnit },
                            set: { setMemberDraft(personID: other.id, unit: $0, edited: true) }
                        )
                    ) {
                        let units = Self.commonUnits
                        ForEach(
                            units.contains(otherUnit) ? units : [otherUnit] + units, id: \.self
                        ) {
                            Text($0).tag($0)
                        }
                    }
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
                if isSearching {
                    LoadingIndicator(label: "Searching foods")
                } else if !query.trimmingCharacters(in: .whitespaces).isEmpty {
                    if searchHits.isEmpty {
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
                                    VStack(alignment: .leading, spacing: 2) {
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

            if query.trimmingCharacters(in: .whitespaces).isEmpty {
                suggestionsContent
            }

            if query.trimmingCharacters(in: .whitespaces).isEmpty, !model.recentFoods.isEmpty,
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
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(item.name)
                                            .font(.subheadline.weight(.medium))
                                            .foregroundStyle(CubbyTokens.foreground)
                                        let amount =
                                            if case .manual = item.source {
                                                "\(item.sourceLabel) · \(item.amountLabel)"
                                            } else {
                                                item.amountLabel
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
                                if logForBoth {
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
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(.cubbyTitle)
                    Text(badge).font(.caption).foregroundStyle(CubbyTokens.graphiteSecondary)
                }
                Spacer()
                if editing == nil {
                    Button("Change", action: onClear)
                        .font(.caption.weight(.medium))
                }
            }

            HStack(spacing: CubbyTokens.Space.sm) {
                TextField(
                    "Amount",
                    text: Binding(
                        get: { usesMemberDrafts ? draftValueText(for: selectedPersonID) : amountValueText },
                        set: {
                            if usesMemberDrafts {
                                setMemberDraft(personID: selectedPersonID, valueText: $0, edited: true)
                            } else {
                                amountValueText = $0
                            }
                        }
                    )
                )
                #if os(iOS)
                    .keyboardType(.decimalPad)
                #endif
                Picker(
                    "Unit",
                    selection: Binding(
                        get: { usesMemberDrafts ? draftUnit(for: selectedPersonID) : amountUnit },
                        set: {
                            if usesMemberDrafts {
                                setMemberDraft(personID: selectedPersonID, unit: $0, edited: true)
                            } else {
                                if selectedHit?.usdaServingAmount != nil, $0 != amountUnit {
                                    amountValueText = $0 == "serving" ? "1" : "100"
                                }
                                amountUnit = $0
                            }
                        }
                    )
                ) {
                    ForEach(unitOptions, id: \.self) { unit in
                        Text(unit).tag(unit)
                    }
                }
                .labelsHidden()
            }

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: CubbyTokens.Space.xs) {
                    ForEach(
                        selectedUsdaUnit == nil || selectedHit?.usdaServingAmount != nil
                            ? ["50", "100", "150", "200", "1", "2"] : ["50", "100", "150", "200"], id: \.self
                    ) { preset in
                        CubbyButton(
                            ["1", "2"].contains(preset)
                                ? "\(preset) \(preset == "1" ? "serving" : "servings")" : preset, role: .quiet
                        ) {
                            let unit =
                                (preset == "1" || preset == "2")
                                ? "serving"
                                : selectedUsdaUnit ?? catalogNutrition?.ingredientComparison?.unit ?? "g"
                            if usesMemberDrafts {
                                setMemberDraft(
                                    personID: selectedPersonID, valueText: preset, unit: unit, edited: true)
                            } else {
                                amountValueText = preset
                                amountUnit = unit
                            }
                        }
                    }
                }
            }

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
            if let value = selectedHit?.usdaServingAmount, let unit = selectedUsdaUnit {
                LabeledContent("1 USDA serving", value: ValueFormat.amount(unit: unit, value: value))
            }
            nutritionMappingNotice
            Toggle("Rough estimate", isOn: $isEstimate)
            if let comparison = catalogNutrition?.ingredientComparison, let amount = parsedAmount {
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
        guard let loadedCatalogNutrition, loadedCatalogNutrition.request == catalogRequest else { return nil }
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
                    (usesMemberDrafts ? draftUnit(for: selectedPersonID) : amountUnit).lowercased()),
                comparison.comparison(for: "serving") == nil
            {
                NutritionWarningLine(
                    message:
                        "Package serving sizes are unavailable. Log a weight or review the serving mappings.")
                Button("Review serving mappings") { showingNutritionEditor = true }
            } else if nutrition.ingredientComparison == nil, nutrition.servingWeight == nil,
                (usesMemberDrafts ? draftUnit(for: selectedPersonID) : amountUnit) == "serving",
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
            VStack(alignment: .leading, spacing: 3) {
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
                    Thumb(
                        url: model.mark(for: draft.markKey)?.imageURL, size: 26, symbol: draft.icon,
                        emoji: model.mark(for: draft.markKey)?.emoji, contentMode: .fill
                    )
                    .offset(x: CGFloat(index) * 9, y: CGFloat(index) * 3)
                }
            }
            .frame(width: 46, height: 34, alignment: .topLeading)
            .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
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
                    Thumb(
                        url: model.mark(for: item.draft.markKey)?.imageURL, size: 32, symbol: item.draft.icon,
                        emoji: model.mark(for: item.draft.markKey)?.emoji, contentMode: .fill
                    )
                    .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 2) {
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
                if logForBoth { pickRecentFood(recent) } else { Task { await quickAddRecent(recent) } }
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
                item.usualAmount.map { "Log \(item.name), \($0.label)" } ?? "Log \(item.name)")
        }
    }

    private func recentFood(from item: DiaryFoodSuggestionItem) -> RecentFrequentFood {
        let source: RecentFrequentFood.Source =
            switch item.draft.source {
            case .product(let id): .product(id: id)
            case .ingredient(let id): .ingredient(id: id)
            case .manual(let nutrients): .manual(nutrients: nutrients)
            }
        let amount = item.usualAmount ?? item.draft.amount
        return RecentFrequentFood(
            id: item.key, name: item.name, source: source, fdcID: item.draft.fdcID,
            lastAmount: amount.map { ($0.value, $0.unit) }, lastEaterID: item.draft.personID,
            count: item.timesLogged, lastDate: item.lastLoggedOn, isEstimate: item.draft.isEstimate)
    }

    // MARK: - Quick Macros

    private var quickMacrosContent: some View {
        Section("Calories & macros") {
            TextField("Name (e.g. Protein shake, Restaurant bowl)", text: $manualName)
            macroField("Calories (kcal)", text: $caloriesText)
            macroField("Protein (g)", text: $proteinText)
            macroField("Carbs (g)", text: $carbsText)
            macroField("Fat (g)", text: $fatText)
            macroField("Fiber (g, optional)", text: $fiberText)

            LabeledContent("Nutrition source", value: "Manual")
            if caloriesText.isEmpty,
                let p = Double(proteinText), let c = Double(carbsText), let f = Double(fatText)
            {
                let computed = p * 4 + c * 4 + f * 9
                Button("Fill calories from macros (\(NutritionFormat.kcal(computed)) kcal)") {
                    caloriesText = NutritionFormat.kcal(computed).replacingOccurrences(of: ",", with: "")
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

    private func macroField(_ title: String, text: Binding<String>) -> some View {
        LabeledContent(title) {
            TextField("0", text: text)
                .multilineTextAlignment(.trailing)
                #if os(iOS)
                    .keyboardType(.decimalPad)
                #endif
                .frame(maxWidth: 110)
        }
    }

    // MARK: - Actions

    private var canSave: Bool {
        guard !selectedPersonID.isEmpty else { return false }
        if mode == .quickMacros {
            return !quickMacrosNutrients.isEmpty
        }
        if selectedHit != nil || selectedRecent != nil {
            if let selectedUsdaUnit {
                return parsedAmount?.unit == selectedUsdaUnit
            }
            if logForBoth, catalogSubject != nil, otherPerson != nil, secondAmount == nil { return false }
            if case .manual = selectedRecent?.source { return true }
            return parsedAmount != nil
        }
        return false
    }

    private func runSearch() async {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            searchHits = []
            isSearching = false
            return
        }
        isSearching = true
        try? await Task.sleep(for: .milliseconds(220))
        guard !Task.isCancelled else { return }
        do {
            let hits = try await model.searchFoods(trimmed)
            guard !Task.isCancelled else { return }
            searchHits = hits
        } catch {
            if !Task.isCancelled {
                errorMessage = error.userMessage
            }
        }
        isSearching = false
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
        amountValueText = "100"
        amountUnit = selectedUsdaUnit ?? "g"
        memberDrafts = [:]
    }

    private func pickRecentFood(_ item: RecentFrequentFood) {
        errorMessage = nil
        searchFocused = false
        selectedRecent = item
        selectedHit = nil
        if let amount = item.lastAmount {
            amountValueText = Self.quantityText(amount.value)
            amountUnit = amount.unit
        } else {
            amountValueText = "1"
            amountUnit = "serving"
        }
        memberDrafts = [:]
        isEstimate = item.isEstimate
    }

    private func quickAddRecent(_ item: RecentFrequentFood) async {
        guard !isSaving, !selectedPersonID.isEmpty else { return }
        errorMessage = nil
        isSaving = true
        defer { isSaving = false }
        do {
            let amount = item.lastAmount ?? (1, "serving")
            let assignments = buildAssignments(baseAmount: amount)
            switch item.source {
            case .product(let id):
                try await model.saveFoodEntries(
                    slot: selectedSlot, existingMealID: selectedSlot == initialSlot ? initialMealID : nil,
                    sourceKind: "product",
                    productID: id, assignments: assignments, isEstimate: item.isEstimate)
            case .ingredient(let id):
                try await model.saveFoodEntries(
                    slot: selectedSlot, existingMealID: selectedSlot == initialSlot ? initialMealID : nil,
                    sourceKind: "ingredient",
                    ingredientID: id, assignments: assignments, isEstimate: item.isEstimate)
            case .manual(let nutrients):
                if let fdcID = item.fdcID {
                    try await model.saveUsdaFoodEntries(
                        slot: selectedSlot, existingMealID: selectedSlot == initialSlot ? initialMealID : nil,
                        editingID: nil, fdcID: fdcID, assignments: assignments, isEstimate: item.isEstimate)
                    break
                }
                try await model.saveFoodEntries(
                    slot: selectedSlot, existingMealID: selectedSlot == initialSlot ? initialMealID : nil,
                    sourceKind: "manual",
                    manualName: item.name, manualNutrients: nutrients,
                    assignments: assignments, isEstimate: item.isEstimate)
            }
            dismiss()
        } catch {
            errorMessage = error.userMessage
        }
    }

    private struct UsualAmountRequest: Equatable {
        let subject: DiaryHistorySubjectInput
        let personID: String
        let otherID: String?
        let slot: DiaryMealSlot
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

    private var usualAmountRequest: UsualAmountRequest? {
        guard editing == nil, mode == .search, let catalogSubject, !selectedPersonID.isEmpty else {
            return nil
        }
        return .init(
            subject: catalogSubject, personID: selectedPersonID,
            otherID: logForBoth ? otherPerson?.id : nil, slot: selectedSlot)
    }

    private var secondAmount: (value: Double, unit: String)? {
        guard let other = otherPerson, let draft = memberDrafts[other.id] else { return nil }
        guard let value = Double(draft.valueText.trimmingCharacters(in: .whitespaces)), value.isFinite,
            value > 0
        else { return nil }
        let unit = draft.unit.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !unit.isEmpty else { return nil }
        return (value, unit)
    }

    private func applyUsualAmounts() async {
        guard let request = usualAmountRequest else { return }
        let fallback = selectedRecent.flatMap { $0.lastEaterID == request.personID ? $0.lastAmount : nil }
        let response = try? await model.client.diaryUsualAmounts(
            .init(
                subjects: [request.subject],
                ledgerPartyIds: [request.personID, request.otherID].compactMap { $0 },
                mealType: request.slot.wireMealType.map { MealType(rawValue: $0) }))
        guard !Task.isCancelled, request == usualAmountRequest else { return }
        if memberDrafts[request.personID]?.edited != true {
            let amount = response?.amounts.first { $0.ledgerPartyId == request.personID }?.usualAmount
            setMemberDraft(
                personID: request.personID,
                valueText: Self.quantityText(amount?.value ?? fallback?.value ?? 100),
                unit: amount?.unit ?? fallback?.unit ?? "g",
                edited: false)
        }
        if let id = request.otherID, memberDrafts[id]?.edited != true {
            let otherFallback = selectedRecent.flatMap { $0.lastEaterID == id ? $0.lastAmount : nil }
            let serving = response?.amounts.first { $0.ledgerPartyId == id }?.usualAmount
            setMemberDraft(
                personID: id,
                valueText: Self.quantityText(serving?.value ?? otherFallback?.value ?? 100),
                unit: serving?.unit ?? otherFallback?.unit ?? "g",
                edited: false)
        }
    }

    private static func quantityText(_ value: Double) -> String {
        value.formatted(
            .number.locale(Locale(identifier: "en_US_POSIX")).grouping(.never).precision(
                .fractionLength(0...6)))
    }

    private func buildAssignments(baseAmount: (value: Double, unit: String)?)
        -> [(personID: String, amount: (value: Double, unit: String)?, scale: Double)]
    {
        var list: [(String, (value: Double, unit: String)?, Double)] = [
            (selectedPersonID, baseAmount, 1.0)
        ]
        if editing == nil, logForBoth, let other = otherPerson {
            let scaledAmount = baseAmount.map {
                (value: max(0.01, ($0.value * secondPersonScale * 10).rounded() / 10), unit: $0.unit)
            }
            if mode == .search, catalogSubject != nil, let secondAmount {
                list.append((other.id, secondAmount, 1))
            } else {
                list.append((other.id, scaledAmount, secondPersonScale))
            }
        }
        return list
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
                case .usdaFood(let fdcID, let unit, _, _, _, _):
                    guard let amount = parsedAmount, amount.unit == unit, amount.value.isFinite
                    else {
                        errorMessage = "Enter the USDA food amount in \(unit)."
                        return
                    }
                    let assignments = buildAssignments(baseAmount: amount)
                    try await model.saveUsdaFoodEntries(
                        slot: selectedSlot, existingMealID: selectedSlot == initialSlot ? initialMealID : nil,
                        editingID: editingEntryID,
                        fdcID: fdcID,
                        assignments: assignments,
                        isEstimate: isEstimate)
                case .recipe:
                    break
                }
                dismiss()
                return
            }

            if let recent = selectedRecent {
                let assignments = buildAssignments(
                    baseAmount: usesMemberDrafts ? parsedAmount : (parsedAmount ?? recent.lastAmount))
                switch recent.source {
                case .product(let id):
                    try await model.saveFoodEntries(
                        slot: selectedSlot, existingMealID: selectedSlot == initialSlot ? initialMealID : nil,
                        sourceKind: "product",
                        productID: id, assignments: assignments, isEstimate: isEstimate)
                case .ingredient(let id):
                    try await model.saveFoodEntries(
                        slot: selectedSlot, existingMealID: selectedSlot == initialSlot ? initialMealID : nil,
                        sourceKind: "ingredient",
                        ingredientID: id, assignments: assignments, isEstimate: isEstimate)
                case .manual(let nutrients):
                    if let fdcID = recent.fdcID {
                        try await model.saveUsdaFoodEntries(
                            slot: selectedSlot,
                            existingMealID: selectedSlot == initialSlot ? initialMealID : nil,
                            editingID: nil, fdcID: fdcID, assignments: assignments, isEstimate: isEstimate)
                        break
                    }
                    try await model.saveFoodEntries(
                        slot: selectedSlot, existingMealID: selectedSlot == initialSlot ? initialMealID : nil,
                        sourceKind: "manual",
                        manualName: recent.name, manualNutrients: nutrients,
                        assignments: assignments, isEstimate: isEstimate)
                }
                dismiss()
            }
        } catch {
            errorMessage = error.userMessage
        }
    }
}
