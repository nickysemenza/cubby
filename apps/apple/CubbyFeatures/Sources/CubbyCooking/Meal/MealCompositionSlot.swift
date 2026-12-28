import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import CubbyRecordWorkflows
import SwiftUI

/// Rules for meal composition views matching `packages/schemas/src/meal-classification.ts` and
/// `apps/web/src/domains/meal/ui/slots.tsx`.
///
/// Only meals that contribute to the shopping list (`cooked`, or unset defaulting to `cooked`)
/// show Shopping; leftovers, takeout, eating out, and other meals keep their recipe scale and
/// remove commands in Dishes without Shopping.
package enum MealCompositionPolicy {
    package static func mealKind(in raw: JSONValue) -> String {
        raw.recordValue("mealKind")?.stringValue ?? "cooked"
    }

    package static func contributesToShoppingList(in raw: JSONValue) -> Bool {
        mealKind(in: raw) == "cooked"
    }

    package static func hasRecipes(in raw: JSONValue) -> Bool {
        !(raw["recipes"]?.arrayValue ?? []).isEmpty
    }

    package static func showsShopping(in raw: JSONValue) -> Bool {
        hasRecipes(in: raw) && contributesToShoppingList(in: raw)
    }

    package static func defaultMode(
        in raw: JSONValue,
        hasOwnPhotos: Bool,
        today: String = HouseholdDay.string(for: Date())
    ) -> MealCompositionSlot.Mode {
        guard showsShopping(in: raw), let date = MealSummaryDay(raw: raw).value else {
            return .dishes
        }
        return date >= today && !hasOwnPhotos ? .shopping : .dishes
    }
}

/// `meal.composition`: Dishes (`report:meal.composition`, carrying Add recipe, Change scale,
/// Remove, portions, mark eaten, and record yield for cooked, leftovers, and takeout meals alike)
/// plus Shopping (`MealStockBreakdown`) only when the meal has recipes and contributes to the
/// shopping list.
package struct MealCompositionSlot: View {
    package enum Mode: String, CaseIterable, Hashable {
        case dishes
        case shopping

        var title: String {
            switch self {
            case .dishes: "Dishes"
            case .shopping: "Shopping"
            }
        }
    }

    let row: EntityRow
    let onChanged: () -> Void
    @State private var chosenMode: Mode?

    package init(row: EntityRow, onChanged: @escaping () -> Void = {}) {
        self.row = row
        self.onChanged = onChanged
    }

    private var canShop: Bool {
        MealCompositionPolicy.showsShopping(in: row.raw)
    }

    private var activeMode: Mode {
        guard canShop else { return .dishes }
        return chosenMode
            ?? MealCompositionPolicy.defaultMode(
                in: row.raw,
                hasOwnPhotos: !MealPhotos.images(in: row).isEmpty)
    }

    private var modeBinding: Binding<Mode> {
        Binding(
            get: { activeMode },
            set: { chosenMode = $0 })
    }

    package var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            if canShop {
                ChoiceStrip(
                    "Meal view",
                    selection: modeBinding,
                    options: Mode.allCases.map { ($0, $0.title) }
                )
                .accessibilityIdentifier("meal.composition.mode")
            }

            switch activeMode {
            case .dishes:
                ReportDetailSlot(
                    slot: .mealComposition,
                    id: row.id,
                    host: ReportHost(entity: .meal, row: row, onChanged: onChanged)
                )
            case .shopping:
                if let day = MealSummaryDay(raw: row.raw).value {
                    MealStockBreakdown(mealID: row.id, day: day)
                        .id(day)
                } else {
                    OpenOnWebButton(
                        target: .route(path: "/meals/shopping-list", query: ["view": "matrix"]),
                        label: "Review the shopping list")
                }
            }
        }
    }
}
