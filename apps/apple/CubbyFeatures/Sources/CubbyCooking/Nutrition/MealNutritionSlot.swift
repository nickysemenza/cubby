import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// `meal.nutrition`: the per-person macro summary from `meal.nutrition` for one meal.
package struct MealNutritionSlot: View {
    let mealID: String
    @Environment(AppModel.self) private var appModel
    @State private var nutrition: MealNutritionModel?
    @State private var loadedMealID: String?

    package init(mealID: String) {
        self.mealID = mealID
    }

    package var body: some View {
        Group {
            if let nutrition {
                switch nutrition.load.state {
                case .loading: LoadingIndicator(label: "Loading nutrition")
                case .failed: EmptyView()
                case .loaded(let summary): MealNutritionPeopleView(summary: summary)
                }
                RetainedLoadFailure(load: nutrition.load) { await nutrition.refresh() }
            } else {
                LoadingIndicator(label: "Loading nutrition")
            }
        }
        .task(id: mealID) {
            // Scrolling back to the same meal rereads it in place.
            if loadedMealID != mealID {
                loadedMealID = mealID
                nutrition = MealNutritionModel(query: .meal(mealID), client: appModel.client)
            }
            await nutrition?.refresh()
        }
        .task(id: appModel.entityMutationRevision) {
            guard appModel.entityMutationRevision > 0, appModel.entityMutationKeys.contains(.meal)
            else { return }
            await nutrition?.refresh()
        }
    }

}
