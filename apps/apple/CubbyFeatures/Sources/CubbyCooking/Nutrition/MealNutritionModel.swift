import CubbyAppCore
import CubbyKit
import Observation

package enum MealNutritionQuery: Hashable {
    case meal(String)
    case day(String)
}

@MainActor
@Observable
package final class MealNutritionModel {
    package let load = RetainedLoad<MealNutritionOut>(context: "meal.nutrition")
    package let query: MealNutritionQuery
    private let client: CubbyClient

    package init(query: MealNutritionQuery, client: CubbyClient) {
        self.query = query
        self.client = client
    }

    package func apply(_ result: Result<MealNutritionOut, any Error>) {
        load.apply(result)
    }

    package func refresh() async {
        await load.refresh { [query, client] in
            switch query {
            case .meal(let id): try await client.mealNutrition(mealID: id)
            case .day(let day): try await client.mealNutrition(on: day)
            }
        }
    }
}
