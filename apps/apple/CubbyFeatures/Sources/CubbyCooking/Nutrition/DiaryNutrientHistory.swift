import CubbyKit
import SwiftUI

struct DiaryNutrientHistory: View {
    let days: [DiaryWeekDaySummary]
    let onSelectDay: (String) -> Void
    @State private var key = "sodium"
    @State private var projected = false

    private var choices: [NutrientCatalogItem] {
        NutrientCatalogItem.all.filter { $0.group != .macros }
    }

    var body: some View {
        DisclosureGroup("Vitamins, minerals and fats") {
            Picker("Nutrient", selection: $key) {
                ForEach(choices) { item in Text(item.label).tag(item.key) }
            }
            Toggle("Include planned food", isOn: $projected)
            if let item = choices.first(where: { $0.key == key }) {
                Text("Values in \(item.unit). A + marks a subtotal with missing values.")
                    .font(.caption).foregroundStyle(.secondary)
                ForEach(days) { day in
                    let row = day.nutrients.first { $0.key.rawValue == key }
                    let value = MeasuredAmount(projected ? row?.projected : row?.actual)
                    Button {
                        onSelectDay(day.date)
                    } label: {
                        LabeledContent {
                            Text(MeasuredText.value(value, style: .mass(item.unit))).monospacedDigit()
                        } label: {
                            Text(DatePresentation.format(day: day.date, as: .weekdayMonthDay) ?? day.date)
                        }
                    }
                }
            }
        }
    }
}
