import CubbyDesignSystem
import CubbyKit
import Foundation
import SwiftUI

struct DiaryEntryReviewRelinkDraft {
    var target: NutritionDiaryModel.FoodSearchHit?
    var historyEnabled = false
    var historySession = 0
    var searchedHistory = false
    var history: [DiaryIntakeEntry] = []
    var nextCursor: String?
    var includedHistory: Set<MealFoodEntryId> = []
    var replacementAmounts: [MealFoodEntryId: DiaryEntryReviewAmountDraft] = [:]

    func change(for primaryID: MealFoodEntryId) -> MealEntryChange? {
        let relinkTarget: MealEntryChangeRelinkTarget
        switch target?.kind {
        case .product(let id): relinkTarget = .product(.init(productId: ProductCode(id)))
        case .ingredient(let id): relinkTarget = .ingredient(.init(ingredientId: id))
        default: return nil
        }

        var rows: [MealEntryChangeRelinkEntriesItem] = []
        for id in [primaryID] + (historyEnabled ? includedHistory.sorted() : []) {
            let replacement = replacementAmounts[id]
            if replacement != nil, replacement?.input == nil { return nil }
            rows.append(.init(id: id, amount: replacement?.input))
        }
        return .relink(.init(target: relinkTarget, entries: rows))
    }

    mutating func setHistoryEnabled(_ enabled: Bool) {
        historyEnabled = enabled
        historySession += 1
        if !enabled {
            for id in includedHistory { replacementAmounts.removeValue(forKey: id) }
            includedHistory.removeAll()
            history.removeAll()
            nextCursor = nil
            searchedHistory = false
        }
    }
}

struct DiaryEntryReviewRelinkFields: View {
    let model: NutritionDiaryModel
    let entry: DiaryEntrySelection
    let food: MealNutritionFoodManual
    @Binding var draft: DiaryEntryReviewRelinkDraft

    @State private var query = ""
    @State private var searchHits: [NutritionDiaryModel.FoodSearchHit] = []
    @State private var isSearching = false
    @State private var searchMessage: String?
    @State private var isLoadingHistory = false
    @State private var historyMessage: String?

    var body: some View {
        targetSection
        Section {
            DiaryEntryReviewAmountFields(
                original: food.amount, draft: amountBinding(food.id), replacesExisting: true)
        } header: {
            Text("Amount for selected entry")
        } footer: {
            Text(
                "Keep the recorded amount, or enter a measured replacement. The preview checks what the catalog food can use."
            )
        }
        historySection
    }

    private var targetSection: some View {
        Section {
            if let target = draft.target {
                targetLabel(target)
                Button("Change catalog food") { draft.target = nil }
            } else {
                TextField("Search products or ingredients", text: $query)
                if isSearching {
                    LoadingIndicator(label: "Searching catalog")
                }
                if let searchMessage {
                    Text(searchMessage)
                        .foregroundStyle(.secondary)
                }
                ForEach(searchHits) { hit in
                    Button {
                        draft.target = hit
                    } label: {
                        targetLabel(hit)
                    }
                }
            }
        } header: {
            Text("Catalog food")
        } footer: {
            Text("Relinked entries follow future nutrition edits to this catalog food.")
        }
        .task(id: query) { await search(query) }
    }

    private var historySection: some View {
        Section {
            Toggle(
                "Find matching history",
                isOn: Binding(
                    get: { draft.historyEnabled },
                    set: {
                        draft.setHistoryEnabled($0)
                        isLoadingHistory = false
                        historyMessage = nil
                    }
                ))
            if draft.historyEnabled {
                if let historyMessage {
                    Text(historyMessage)
                        .foregroundStyle(.secondary)
                }
                ForEach(draft.history, id: \.entry) { row in
                    if case .food(let reference) = row.entry {
                        historyRow(row, id: reference.id)
                    }
                }
                if isLoadingHistory {
                    LoadingIndicator(label: "Searching diary history")
                } else if !draft.searchedHistory || draft.nextCursor != nil {
                    Button(draft.searchedHistory ? "Load next page" : "Search history") {
                        Task { await loadHistory() }
                    }
                }
                if draft.searchedHistory && draft.history.isEmpty && !isLoadingHistory
                    && historyMessage == nil
                {
                    Text(
                        draft.nextCursor == nil
                            ? "No matching entries found." : "No matching entries in the pages loaded."
                    )
                    .foregroundStyle(.secondary)
                }
            }
        } header: {
            Text("Matching history")
        } footer: {
            Text(
                "Searches the same person’s selected day and previous \(Self.historyLookbackDays) days for manual entries with the same name. Select only entries you recognize as the same food."
            )
        }
        .task(id: draft.historySession) {
            if draft.historyEnabled && !draft.searchedHistory { await loadHistory() }
        }
    }

    @ViewBuilder private func historyRow(_ row: DiaryIntakeEntry, id: MealFoodEntryId) -> some View {
        let selected = draft.includedHistory.contains(id)
        Toggle(
            isOn: Binding(
                get: { draft.includedHistory.contains(id) },
                set: { included in
                    if included {
                        draft.includedHistory.insert(id)
                    } else {
                        draft.includedHistory.remove(id)
                        draft.replacementAmounts.removeValue(forKey: id)
                    }
                }
            )
        ) {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text(row.name)
                Text(
                    DiaryEntryReviewFormat.context(
                        DatePresentation.format(day: row.date.rawValue, as: .dateShort) ?? row.date.rawValue,
                        row.mealType?.rawValue.capitalized,
                        DiaryEntryReviewFormat.amount(row.amount))
                )
                .font(.subheadline)
                .foregroundStyle(.secondary)
                if let usda = row.nutritionProvenance?.usda {
                    Text(usda.description)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
            }
        }
        .disabled(!selected && draft.includedHistory.count >= 49)
        if selected {
            DiaryEntryReviewEvidence(evidence: row.evidence)
            DiaryEntryReviewAmountFields(
                original: row.amount, draft: amountBinding(id), replacesExisting: true)
        }
    }

    private func targetLabel(_ hit: NutritionDiaryModel.FoodSearchHit) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Text(hit.title)
                .foregroundStyle(.primary)
            Text(DiaryEntryReviewFormat.context(hit.badge, hit.subtitle))
                .font(.subheadline)
                .foregroundStyle(.secondary)
        }
        .accessibilityElement(children: .combine)
    }

    private func amountBinding(_ id: MealFoodEntryId) -> Binding<DiaryEntryReviewAmountDraft?> {
        Binding(
            get: { draft.replacementAmounts[id] },
            set: { draft.replacementAmounts[id] = $0 }
        )
    }

    private func search(_ input: String) async {
        searchHits = []
        searchMessage = nil
        isSearching = false
        let text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        isSearching = true
        do {
            try await Task.sleep(for: .milliseconds(250))
            let hits = try await model.searchFoods(text, catalogOnly: true).filter { hit in
                switch hit.kind {
                case .product, .ingredient: true
                case .recipe, .usdaFood: false
                }
            }
            try Task.checkCancellation()
            guard query == input else { return }
            searchHits = hits
            if hits.isEmpty { searchMessage = "No products or ingredients found." }
            isSearching = false
        } catch is CancellationError {
            return
        } catch {
            guard query == input, !Task.isCancelled else { return }
            searchMessage = error.userMessage
            isSearching = false
        }
    }

    /// Days before the selected one that the history search covers.
    private static let historyLookbackDays = 89

    private func loadHistory() async {
        let day = food.meal.date
        guard draft.historyEnabled, !isLoadingHistory,
            let start = NutritionFormat.shiftDay(day.rawValue, by: -Self.historyLookbackDays)
        else { return }
        isLoadingHistory = true
        historyMessage = nil
        let cursor = draft.nextCursor
        let session = draft.historySession
        defer {
            if draft.historySession == session { isLoadingHistory = false }
        }
        do {
            let page = try await model.client.diaryIntakeRange(
                .init(
                    partyId: entry.personID, from: PlainDate(rawValue: start), to: day,
                    sourceKinds: [.manual], cursor: cursor))
            try Task.checkCancellation()
            guard draft.historyEnabled, draft.historySession == session else { return }
            let name = Self.matchingName(food.name)
            var seen = Set(draft.history.map(\.entry))
            for row in page.items where row.sourceKind == .manual && Self.matchingName(row.name) == name {
                guard case .food(let ref) = row.entry, ref.id != food.id, seen.insert(row.entry).inserted
                else {
                    continue
                }
                draft.history.append(row)
            }
            draft.searchedHistory = true
            draft.nextCursor = page.nextCursor
        } catch is CancellationError {
            return
        } catch {
            guard draft.historyEnabled, draft.historySession == session, !Task.isCancelled else { return }
            historyMessage = error.userMessage
        }
    }

    private static func matchingName(_ name: String) -> String {
        name.split(whereSeparator: \.isWhitespace).joined(separator: " ").lowercased()
    }
}
