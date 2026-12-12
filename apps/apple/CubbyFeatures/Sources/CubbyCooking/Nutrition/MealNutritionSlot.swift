import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// `meal.nutrition`: the per-person macro summary from `meal.nutrition` for one meal.
package struct MealNutritionSlot: View {
    let mealID: String
    @Environment(AppModel.self) private var appModel
    @State private var nutrition: MealNutritionModel?

    package init(mealID: String) {
        self.mealID = mealID
    }

    package var body: some View {
        Group {
            if let nutrition {
                switch nutrition.state {
                case .loading:
                    LoadingIndicator(label: "Loading nutrition")
                case .failed(let message):
                    InlineLoadFailure(message: message, isRetrying: nutrition.isLoading) {
                        await nutrition.refresh()
                    }
                case .loaded(let summary):
                    MealNutritionPeopleView(summary: summary)
                }
                if let error = nutrition.refreshError, case .loaded = nutrition.state {
                    InlineLoadFailure(message: error, isRetrying: nutrition.isLoading) {
                        await nutrition.refresh()
                    }
                }
            } else {
                LoadingIndicator(label: "Loading nutrition")
            }
        }
        .task(id: mealID) {
            let model = MealNutritionModel(query: .meal(mealID), client: appModel.client)
            nutrition = model
            await model.refresh()
        }
        .task(id: appModel.entityMutationRevision) {
            guard appModel.entityMutationRevision > 0, appModel.entityMutationKeys.contains(.meal)
            else { return }
            await nutrition?.refresh()
        }
    }

}
