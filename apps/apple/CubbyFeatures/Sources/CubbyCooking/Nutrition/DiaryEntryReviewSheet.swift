import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import Foundation
import SwiftUI

/// Present with a fixed selection. A new presentation starts a new review.
struct DiaryEntryReviewSheet: View {
    enum Mode: Equatable {
        case edit
        case relink
        case resolveDuplicates

        var title: String {
            switch self {
            case .edit: "Edit food entry"
            case .relink: "Relink food entry"
            case .resolveDuplicates: "Resolve duplicates"
            }
        }
    }

    private enum Review {
        case edit(SaveMealFoodInputManual)
        case entryChange(MealEntryChange, EntryChangeOut)
    }

    let model: NutritionDiaryModel
    let mode: Mode
    let entries: [DiaryEntrySelection]

    @Environment(\.dismiss) private var dismiss
    @State private var manualDraft: DiaryEntryReviewManualDraft
    @State private var refreshedManualFood: MealNutritionFoodManual?
    @State private var relinkDraft = DiaryEntryReviewRelinkDraft()
    @State private var keeperID: String?
    @State private var review: Review?
    @State private var isWorking = false
    @State private var message: String?
    @State private var manualNeedsRefresh = false

    init(model: NutritionDiaryModel, mode: Mode, entries: [DiaryEntrySelection]) {
        self.model = model
        self.mode = mode
        self.entries = entries
        let manual: MealNutritionFoodManual? =
            if entries.count == 1, case .manual(let food) = entries[0].food { food } else { nil }
        _manualDraft = State(initialValue: DiaryEntryReviewManualDraft(food: manual))  // state-init-ok
    }

    var body: some View {
        NavigationStack {
            Form {
                if let message {
                    Section {
                        Label(message, icon: .warning)
                    }
                }
                if let review {
                    reviewSections(review)
                } else {
                    editorSections
                }
                if isWorking {
                    LoadingIndicator(label: "Updating review")
                }
            }
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle(review == nil ? mode.title : "Review changes")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    if review != nil {
                        Button("Back to edits") {
                            review = nil
                            message = nil
                        }
                        .disabled(isWorking)
                    } else {
                        Button("Cancel") { dismiss() }
                            .disabled(isWorking)
                    }
                }
            }
        }
        .interactiveDismissDisabled(isWorking)
    }

    @ViewBuilder private var editorSections: some View {
        switch mode {
        case .edit:
            if let entry = entries.first, case .manual(let original) = entry.food {
                let food = refreshedManualFood ?? original
                Section("Selected entry") {
                    entryLabel(entry)
                    DiaryEntryReviewEvidence(evidence: food.evidence.valueIfPresent ?? nil)
                    if let usda = food.usda {
                        LabeledContent("Nutrition source", value: usda.food.description)
                    }
                }
                DiaryEntryReviewManualFields(draft: $manualDraft)
                    .disabled(isWorking || manualNeedsRefresh)
                Section {
                    Button("Review edit") {
                        guard let input = manualDraft.input(for: food, personID: entry.personID) else {
                            return
                        }
                        message = nil
                        review = .edit(input)
                    }
                    .disabled(
                        isWorking || model.isMutating || manualNeedsRefresh
                            || manualDraft.input(for: food, personID: entry.personID) == nil)
                }
            } else {
                Text("Select one manual food entry to edit.")
            }
        case .relink:
            if entries.count == 1, let entry = entries.first,
                case .manual(let food) = entry.food
            {
                Section("Selected entry") {
                    entryLabel(entry)
                    DiaryEntryReviewEvidence(evidence: food.evidence.valueIfPresent ?? nil)
                    if let usda = food.usda {
                        LabeledContent("Nutrition source", value: usda.food.description)
                    }
                }
                DiaryEntryReviewRelinkFields(model: model, entry: entry, food: food, draft: $relinkDraft)
                    .disabled(isWorking)
                Section {
                    Button("Preview relink") {
                        guard let change = relinkDraft.change(for: food.id) else { return }
                        startPreview(change)
                    }
                    .disabled(isWorking || model.isMutating || relinkDraft.change(for: food.id) == nil)
                }
            } else {
                Text("Select one manual food entry to relink.")
            }
        case .resolveDuplicates:
            if duplicateEntriesAreValid {
                Section {
                    ForEach(entries) { entry in
                        Button {
                            keeperID = entry.id
                        } label: {
                            HStack(alignment: .top) {
                                entryLabel(entry)
                                Spacer()
                                if keeperID == entry.id {
                                    Image(.check)
                                        .accessibilityHidden(true)
                                }
                            }
                        }
                        .accessibilityAddTraits(keeperID == entry.id ? .isSelected : [])
                        .disabled(isWorking)
                    }
                } header: {
                    Text("Entry to keep")
                } footer: {
                    Text("The preview will show what happens if you remove the other selected entries.")
                }
                Section {
                    Button("Preview removal") {
                        guard let change = duplicateChange else { return }
                        startPreview(change)
                    }
                    .disabled(isWorking || model.isMutating || duplicateChange == nil)
                }
            } else {
                Text("Select 2 to 21 entries from the same person and day.")
            }
        }
    }

    @ViewBuilder private func reviewSections(_ review: Review) -> some View {
        switch review {
        case .edit(let input):
            if let entry = entries.first, case .manual(let original) = entry.food {
                DiaryEntryReviewManualSummary(original: refreshedManualFood ?? original, edited: input)
            }
            Section {
                Button("Save this entry") { startApply(review) }
                    .disabled(isWorking || model.isMutating)
            }
        case .entryChange(_, let preview):
            DiaryEntryReviewPreview(preview: preview)
            Section {
                if mode == .resolveDuplicates {
                    Button("Remove reviewed duplicates", role: .destructive) { startApply(review) }
                        .disabled(isWorking || model.isMutating || !DiaryEntryReviewPreview.canApply(preview))
                } else {
                    Button("Relink reviewed entries") { startApply(review) }
                        .disabled(isWorking || model.isMutating || !DiaryEntryReviewPreview.canApply(preview))
                }
            }
        }
    }

    private func entryLabel(_ entry: DiaryEntrySelection) -> some View {
        let date = entry.food.meal?.date.rawValue
        let person = model.people.first { $0.id == entry.personID }?.name
        let meal = entry.food.meal.map { DiaryMealSlot.from(meal: $0).title }
        let state = entry.food.diaryState.label
        let calories = MeasuredAmount(entry.food.totals?.macros.calories)
        let calorieText = calories.total == nil ? nil : MeasuredText.label(calories, style: .calories)
        return VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Text(entry.food.name)
                .foregroundStyle(.primary)
            Text(DiaryEntryReviewFormat.context(person, date, meal))
                .foregroundStyle(.secondary)
                .font(.subheadline)
            Text(
                DiaryEntryReviewFormat.context(
                    DiaryEntryReviewFormat.amount(entry.food.amount, grams: entry.food.grams), calorieText,
                    state)
            )
            .foregroundStyle(.secondary)
            .font(.subheadline)
        }
        .accessibilityElement(children: .combine)
    }

    private var duplicateEntriesAreValid: Bool {
        guard (2...21).contains(entries.count), let first = entries.first,
            let date = first.food.meal?.date
        else { return false }
        return Set(entries.map(\.id)).count == entries.count
            && entries.allSatisfy {
                $0.personID == first.personID && $0.food.meal?.date == date && Self.reference(for: $0) != nil
            }
    }

    private var duplicateChange: MealEntryChange? {
        guard duplicateEntriesAreValid, let keep = entries.first(where: { $0.id == keeperID }),
            let reference = Self.reference(for: keep)
        else { return nil }
        return .resolveDuplicates(
            .init(
                keep: reference, remove: entries.filter { $0.id != keep.id }.compactMap(Self.reference(for:)))
        )
    }

    private static func reference(for entry: DiaryEntrySelection) -> DiaryEntryRef? {
        guard let mealID = entry.food.meal?.id else { return nil }
        if let foodID = entry.food.foodEntryID {
            return .food(.init(mealId: mealID, id: foodID))
        }
        guard case .recipe(let recipe) = entry.food else { return nil }
        return .recipePortion(
            .init(
                mealRecipeId: recipe.mealRecipeId, mealId: mealID, ledgerPartyId: entry.personID))
    }

    private func startPreview(_ change: MealEntryChange) {
        guard !isWorking, !model.isMutating else { return }
        message = nil
        isWorking = true
        Task {
            defer { isWorking = false }
            do {
                let preview = try await model.client.previewDiaryEntryChange(.init(change: change))
                review = .entryChange(change, preview)
            } catch {
                message = error.userMessage
            }
        }
    }

    private func startApply(_ review: Review) {
        guard !isWorking, !model.isMutating, !manualNeedsRefresh else { return }
        if case .entryChange(_, let preview) = review, !DiaryEntryReviewPreview.canApply(preview) { return }
        message = nil
        isWorking = true
        model.beginMutation()
        Task {
            defer {
                isWorking = false
                model.endMutation()
            }
            do {
                switch review {
                case .edit(let input):
                    guard input.expectedRevision != nil else {
                        manualNeedsRefresh = true
                        self.review = nil
                        message = "Refresh the diary before editing this entry."
                        return
                    }
                    _ = try await model.client.saveDiaryFood(.manual(input))
                case .entryChange(let change, let preview):
                    _ = try await model.client.applyDiaryEntryChange(
                        .init(
                            change: change, expectedFingerprint: preview.fingerprint))
                }
                model.onDiaryMutation(banner: nil)
                await model.load(forceHistory: true)
                dismiss()
            } catch {
                self.review = nil
                if let apiError = error as? CubbyAPIError,
                    apiError.status == 409 || apiError.detail?.code == "RECORD_WORK_STALE"
                {
                    if case .edit = review {
                        await refreshManualEdit()
                    } else {
                        message = "The diary or catalog changed. Preview again before confirming."
                    }
                } else {
                    message = error.userMessage
                }
            }
        }
    }

    private func refreshManualEdit() async {
        manualNeedsRefresh = true
        message = "This entry changed. Reopen it from the diary to edit the latest values."
        await model.load()
        guard model.summaryLoad.failure == nil,
            let entry = entries.first, case .manual(let original) = entry.food,
            let food = model.summary?.people.first(where: { $0.id == entry.personID })?.foods.first(
                where: { $0.foodEntryID == original.id }),
            case .manual(let current) = food
        else { return }
        let base = refreshedManualFood ?? original
        // Keep the draft only when the refreshed entry still has the values it was edited against.
        guard current.revision != nil, current.revision != base.revision, current.meal.id == base.meal.id,
            current.name == base.name, current.amount == base.amount, current.nutrients == base.nutrients,
            current.isEstimate == base.isEstimate, current.usda == base.usda
        else { return }
        refreshedManualFood = current
        manualNeedsRefresh = false
        message = "The diary was refreshed. Review your edits again before saving."
    }

}
