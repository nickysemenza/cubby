import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// Open on demand so browsing the catalog never loads each person's Diary.
package struct FoodHistoryButton: View {
    let subject: DiaryHistorySubject
    @State private var showingHistory = false

    package init(subject: DiaryHistorySubject) {
        self.subject = subject
    }

    package var body: some View {
        Button {
            showingHistory = true
        } label: {
            Text("Food history")
                .frame(minHeight: CubbyTokens.hitTarget, alignment: .leading)
                .contentShape(Rectangle())
        }
        .buttonStyle(.borderless)
        .sheet(isPresented: $showingHistory) {
            FoodHistorySheet(subject: subject)
        }
    }
}

private struct FoodHistorySheet: View {
    let subject: DiaryHistorySubject
    @Environment(AppModel.self) private var appModel
    @Environment(\.dismiss) private var dismiss
    @State private var history: DiaryFoodHistoryOut?
    @State private var failure: String?
    @State private var revision = 0

    var body: some View {
        NavigationStack {
            List {
                if let failure {
                    InlineLoadFailure(message: failure) { revision += 1 }
                } else if let history {
                    Section {
                        Text(history.name).font(.headline)
                        Text(
                            "Direct servings recorded in the Diary over the last \(SharedConstants.foodHistoryDays) days."
                        )
                        .font(.subheadline).foregroundStyle(.secondary)
                    }
                    if history.people.isEmpty {
                        Text("No servings recorded in this period.").foregroundStyle(.secondary)
                    }
                    ForEach(history.people, id: \.eater.id) { person in
                        Section(person.eater.name) {
                            LabeledContent("Times eaten") {
                                Text(ValueFormat.count(Double(person.timesEaten), maxFractionDigits: 0))
                                    .monospacedDigit()
                            }
                            if person.timesPlanned > 0 {
                                LabeledContent("Planned") {
                                    Text(ValueFormat.count(Double(person.timesPlanned), maxFractionDigits: 0))
                                        .monospacedDigit()
                                }
                            }
                            if let amount = person.typicalAmount {
                                LabeledContent(
                                    "Usual serving",
                                    value: ValueFormat.amount(unit: amount.unit, value: amount.value))
                            }
                            if case .recipe(let recipe) = subject {
                                NavigationLink("Log again") {
                                    RecipeQuickLogSheet(
                                        recipe: .init(id: recipe.recipeId, name: history.name),
                                        day: HouseholdDay.string(for: .now),
                                        initialSlot: .defaultForCurrentTime(),
                                        initialPersonID: person.eater.id,
                                        people: history.people.map {
                                            .init(id: $0.eater.id, name: $0.eater.name)
                                        }
                                    ) { revision += 1 }
                                }
                            } else if let amount = person.typicalAmount, subject.input != nil {
                                NavigationLink("Log again") {
                                    RepeatServing(subject: subject, person: person, amount: amount) {
                                        revision += 1
                                    }
                                }
                            }
                            ForEach(person.entries, id: \.self) { entry in
                                NavigationLink {
                                    DailyNutritionView(day: entry.date.rawValue)
                                } label: {
                                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                                        Text(
                                            DatePresentation.format(day: entry.date.rawValue, as: .dateShort)
                                                ?? entry.date.rawValue)
                                        Text(entryCaption(entry)).font(.subheadline).foregroundStyle(
                                            .secondary)
                                    }
                                }
                            }
                            if person.truncated {
                                Text("Showing the latest \(person.entries.count) entries.").font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }
                    if history.usedInRecipeCount > 0 {
                        let recipes = uniqueRecipes(history.usedInRecipes)
                        Section("Used in recipes (\(history.usedInRecipeCount))") {
                            ForEach(recipes, id: \.recipeId) { usage in
                                RecordReferenceLink(
                                    ref: .init(entity: .recipe, id: usage.recipeId, title: usage.name),
                                    openAction: {
                                        dismiss()
                                        appModel.navigator.openRecord(.init(key: .recipe, id: usage.recipeId))
                                    })
                            }
                            if history.usedInRecipeCount > recipes.count {
                                Text("Showing \(recipes.count) recipes.")
                                    .font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }
                } else {
                    LoadingIndicator(label: "Loading food history")
                }
            }
            .sunroomListCanvas()
            .navigationTitle("Food history")
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Done") { dismiss() } } }
            .task(id: revision) {
                failure = nil
                do {
                    let result = try await appModel.client.diaryFoodHistory(.init(subject: subject))
                    guard !Task.isCancelled else { return }
                    history = result
                } catch  where !Task.isCancelled { failure = error.userMessage } catch { return }
            }
        }
        #if os(macOS)
            .frame(minWidth: 420, minHeight: 420)
        #endif
    }

    private func uniqueRecipes(_ usages: [DiaryRecipeUsage]) -> [DiaryRecipeUsage] {
        var seen = Set<String>()
        return usages.filter { seen.insert($0.recipeId).inserted }
    }

    private func entryCaption(_ entry: DiaryHistoryEntry) -> String {
        let state: String =
            switch entry.intakeState {
            case .logged: "Logged"
            case .planned: "Planned"
            case .skipped: "Skipped"
            case .assumedEaten: "Assumed eaten"
            case .unrecognized: "Unknown"
            }
        return [
            entry.mealType.map { DiaryMealSlot.from(mealType: $0.rawValue).title },
            entry.amount.map { ValueFormat.amount(unit: $0.unit, value: $0.value) }, state,
        ].compactMap { $0 }.joined(separator: " · ")
    }
}

private struct RepeatServing: View {
    let subject: DiaryHistorySubject
    let person: DiaryPersonHistory
    let amount: MealFoodAmount
    let onSave: () -> Void
    @Environment(AppModel.self) private var appModel
    @Environment(\.dismiss) private var dismiss
    @State private var slot = DiaryMealSlot.defaultForCurrentTime()
    @State private var quantity = ""
    @State private var saving = false
    @State private var failure: String?

    private var value: Double? { try? Double(quantity, format: .number) }

    var body: some View {
        Form {
            Section("Today · \(person.eater.name)") {
                MealSlotPicker(selection: $slot, showsIcons: false)
                TextField("Amount (\(amount.unit))", text: $quantity)
                    #if os(iOS)
                        .keyboardType(.decimalPad)
                    #endif
            }
            if let failure { ActionFailureNotice(message: failure) }
            Button("Log serving") {
                guard let value, !saving else { return }
                saving = true
                Task { await save(value) }
            }.disabled((value ?? 0) <= 0 || value?.isFinite != true)
        }
        .disabled(saving)
        .navigationTitle("Log again")
        .onAppear { quantity = amount.value.formatted(.number.precision(.fractionLength(0...6))) }
    }

    private func save(_ value: Double) async {
        defer { saving = false }
        guard let wireType = slot.wireMealType else { return }
        let entry: DiaryLogInputEntriesItem
        let serving = MealFoodAmountInput(value: value, unit: amount.unit)
        switch subject {
        case .product(let product):
            entry = .product(
                .init(
                    ledgerPartyId: person.eater.id, productId: product.productId, amount: serving,
                    isEstimate: false))
        case .ingredient(let ingredient):
            entry = .ingredient(
                .init(
                    ledgerPartyId: person.eater.id, ingredientId: ingredient.ingredientId, amount: serving,
                    isEstimate: false))
        case .recipe, .unrecognized: return
        }
        do {
            _ = try await appModel.client.logDiaryFoods(
                .init(
                    date: PlainDate(rawValue: HouseholdDay.string(for: .now)),
                    mealType: MealType(rawValue: wireType), entries: [entry]))
            appModel.recordEntityMutation(keys: [.meal])
            onSave()
            dismiss()
        } catch { failure = error.userMessage }
    }
}
