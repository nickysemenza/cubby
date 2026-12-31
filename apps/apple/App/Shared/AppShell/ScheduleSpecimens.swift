import CubbyCalendar
import CubbyCooking
import CubbyDesignSystem
import CubbyDesignSystemKitchenSink
import CubbyKit
import SwiftUI

enum ScheduleSpecimens {
    static let entries: [DesignSystemCatalogEntry] = [
        .rendered(
            "calendarEntries", layer: .entityChrome, title: "Calendar entries",
            files: [
                "CubbyCalendar/CalendarEventViews.swift",
                "CubbyCalendar/CalendarPresentation.swift",
            ],
            summary: "Timed and all-day events, the calendar-tinted surface, and a task due on the schedule."
        ) { CalendarEntriesSpecimen(config: $0) },
        .rendered(
            "diaryBudgetEvidence", layer: .entityChrome, title: "Diary budget evidence",
            files: ["CubbyCooking/Nutrition/DiaryBudgetStrip.swift"],
            summary: "Certainly eaten, possible or planned, and certainly over budget."
        ) { _ in DiaryBudgetEvidenceSpecimen() },
        .rendered(
            "diaryNutrientTrends", layer: .entityChrome, title: "Diary nutrient trends",
            files: ["CubbyCooking/Nutrition/NutrientTrendChart.swift"],
            summary: "Measured and estimated intake, planned food, and the calorie goal."
        ) { _ in DiaryNutrientTrendSpecimen() },
        .rendered(
            "recipeQuantity", layer: .entityChrome, title: "Recipe quantities",
            files: ["CubbyCooking/Recipe/QuantityDisplay.swift"],
            summary: "Authored ranges and their equivalents at the current scale."
        ) { _ in
            QuantityDisplay(.init(unit: "g", value: 120, upperValue: 180), factor: 2)
        },
        .rendered(
            "mealLogging", layer: .entityChrome, title: "Meal logging",
            files: [
                "CubbyCooking/Nutrition/MealSlotPicker.swift",
                "CubbyCooking/Nutrition/NutrientFactsViews.swift",
                "CubbyCooking/Nutrition/FoodIdentityPresentation.swift",
            ],
            summary:
                "Meal and diner pickers, responsive nutrient figures, and a warning when coverage is incomplete."
        ) { MealLoggingSpecimen(config: $0) },
    ]
}

private struct CalendarEntriesSpecimen: View {
    let config: KitchenSinkConfig
    @State private var showsEvent = false

    var body: some View {
        let day = CalendarDays.epochDay(year: 2027, month: 4, day: 17)
        let event = CalendarEntry(
            key: "potting-workshop", kind: .event,
            title: config.pick("Potting workshop", "Spring propagation workshop and seed tray preparation"),
            start: day, end: day + 1, isAllDay: false, isRecurring: true,
            startAt: Date(timeIntervalSince1970: 1_808_000_000),
            endAt: Date(timeIntervalSince1970: 1_808_003_600),
            location: "Garden workshop",
            eventCalendars: [
                CalendarEventSourceBadge(id: "garden", name: "Sample garden", hexColor: "#398362"),
                CalendarEventSourceBadge(id: "workshops", name: "Sample workshops", hexColor: "#8665BC"),
            ]
        )
        let allDay = CalendarEntry(
            key: "seed-swap", kind: .event, title: "Seed swap", start: day, end: day + 2)
        let task = CalendarEntry(
            key: "sand-bench", kind: .task, recordID: "TSK-3K8P", title: "Sand the potting bench",
            detail: "Garden workshop", start: day - 1, end: day, dueDay: day - 1)

        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            Button {
                showsEvent = true
            } label: {
                CalendarEventRow(entry: event, ongoing: true, showsCalendars: true)
            }
            .buttonStyle(.plain)
            CalendarEntryRow(entry: allDay, today: day, showsDetail: false)
            CalendarEntryRow(entry: task, today: day)
        }
        .sheet(isPresented: $showsEvent) {
            NavigationStack {
                CalendarEventDetail(entry: event)
                    .toolbar {
                        Button("Done") { showsEvent = false }
                    }
            }
            #if os(macOS)
                .frame(minWidth: 360, minHeight: 260)
            #endif
        }
    }
}

private struct MealLoggingSpecimen: View {
    let config: KitchenSinkConfig
    @State private var meal: DiaryMealSlot = .lunch
    @State private var diner = "sample-diner-a"

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            MealSlotPicker(selection: $meal)
            DinerPicker(
                people: [
                    NutritionPersonOption(id: "sample-diner-a", name: "Sample diner A"),
                    NutritionPersonOption(id: "sample-diner-b", name: "Sample diner B"),
                ],
                selection: $diner
            )
            Divider()
            NutritionDisplayFacts(
                basis: "Pea soup · per bowl",
                rows: [
                    .init(key: "kcal", label: "Energy", amount: 240, isInferred: false),
                    .init(key: "protein", label: "Protein", amount: 14, isInferred: false),
                    .init(key: "carbs", label: "Carbohydrate", amount: 36, isInferred: false),
                    .init(key: "fat", label: "Fat", amount: nil, isInferred: false),
                ]
            )
            .frame(maxWidth: config.pick(.infinity, 180), alignment: .leading)
            NutritionWarningLine(
                message: config.pick(
                    "Fat is missing from the source.",
                    "The source does not list fat for this preparation. The meal total will stay partial until the missing amount is recorded."
                )
            )
        }
    }
}
