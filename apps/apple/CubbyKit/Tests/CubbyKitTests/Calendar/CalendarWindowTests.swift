import Testing

@testable import CubbyKitWorkflows

@Suite("Calendar window")
struct CalendarWindowTests {
    @Test("A completed task counts once however many days it covers")
    func completedTasksAreDistinct() {
        func task(_ id: String, isDone: Bool) -> CalendarEntry {
            CalendarEntry(
                key: "task:\(id)", kind: .task, recordID: id, title: "Synthetic", start: 0, end: 3,
                isDone: isDone)
        }
        let window = CalendarWindow(
            range: DayRange(start: 0, end: 4),
            entries: [
                task("TSK-2222", isDone: true), task("TSK-3333", isDone: false),
                task("TSK-4444", isDone: true),
            ],
            days: [
                0: CalendarDay(itemKeys: ["task:TSK-2222", "task:TSK-3333"]),
                1: CalendarDay(itemKeys: ["task:TSK-2222"]),
                2: CalendarDay(itemKeys: ["task:TSK-2222", "task:TSK-4444"]),
            ])
        #expect(window.completedTaskCount(DayRange(start: 0, end: 4)) == 2)
        #expect(window.completedTaskCount(DayRange(start: 0, end: 2)) == 1)
        #expect(
            window.completedTaskCount(DayRange(start: 0, end: 4)) { $0.recordID == "TSK-4444" } == 1)
    }
}
