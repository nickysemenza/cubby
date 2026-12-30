import CubbyDesignSystem
import SwiftUI

/// The meals food can be logged to; "Other meals" is never a choice.
package struct MealSlotPicker: View {
    var title = "Meal"
    @Binding var selection: DiaryMealSlot
    var showsIcons = true

    package init(title: String = "Meal", selection: Binding<DiaryMealSlot>, showsIcons: Bool = true) {
        self.title = title
        self._selection = selection
        self.showsIcons = showsIcons
    }

    package var body: some View {
        Picker(title, selection: $selection) {
            ForEach(DiaryMealSlot.allCases.filter { $0 != .unslotted }) { slot in
                if showsIcons {
                    Label(slot.title, icon: slot.icon).tag(slot)
                } else {
                    Text(slot.title).tag(slot)
                }
            }
        }
    }
}

package struct DinerPicker: View {
    let people: [NutritionPersonOption]
    @Binding var selection: String

    package init(people: [NutritionPersonOption], selection: Binding<String>) {
        self.people = people
        self._selection = selection
    }

    package var body: some View {
        Picker("For", selection: $selection) {
            ForEach(people) { Text($0.name).tag($0.id) }
        }
    }
}
