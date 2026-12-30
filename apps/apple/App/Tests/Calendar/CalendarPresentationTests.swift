import CubbyCalendar
import CubbyKit
import Testing

@Suite("Calendar presentation")
@MainActor
struct CalendarPresentationTests {
    private func projectEntry(title: String = "Synthetic project", isDone: Bool = false) -> CalendarEntry {
        CalendarEntry(
            key: "project:PRJ-1001", kind: .project, recordID: "PRJ-1001", title: title,
            start: 0, end: 5, isDone: isDone)
    }

    @Test func projectAnnouncementSaysStatusOnceAndRetainsKindText() {
        var card = CalendarCard()
        card.statusLabel = "In progress"
        card.context = "In progress · Home improvement"
        card.detail = "Day 2 of 5"

        let spoken = CalendarStyle.accessibilityLabel(entry: projectEntry(), card: card, late: nil)
        #expect(spoken == "Project, Synthetic project, In progress, Home improvement, Day 2 of 5")
    }

    @Test func projectAnnouncementWithoutKindDropsDuplicateStatusOnlyContext() {
        var card = CalendarCard()
        card.statusLabel = "In progress"
        card.context = "In progress"
        card.detail = "Day 2 of 5"

        let spoken = CalendarStyle.accessibilityLabel(entry: projectEntry(), card: card, late: nil)
        #expect(spoken == "Project, Synthetic project, In progress, Day 2 of 5")
    }

    @Test func projectAnnouncementKeepsStatusWhenContextIsAbsentOrDistinct() {
        var withoutContext = CalendarCard()
        withoutContext.statusLabel = "In progress"
        #expect(
            CalendarStyle.accessibilityLabel(entry: projectEntry(), card: withoutContext, late: nil)
                == "Project, Synthetic project, In progress")

        var distinctContext = CalendarCard()
        distinctContext.statusLabel = "In progress"
        distinctContext.context = "Home improvement"
        #expect(
            CalendarStyle.accessibilityLabel(entry: projectEntry(), card: distinctContext, late: nil)
                == "Project, Synthetic project, In progress, Home improvement")
    }

    @Test func nonProjectAnnouncementKeepsContextIntact() {
        let task = CalendarEntry(
            key: "task:TSK-1001", kind: .task, recordID: "TSK-1001", title: "Synthetic task",
            start: 0, end: 1)
        var card = CalendarCard()
        card.statusLabel = "Blocked"
        card.context = "Blocked · Carpentry"

        let spoken = CalendarStyle.accessibilityLabel(entry: task, card: card, late: nil)
        #expect(spoken == "Task, Synthetic task, Blocked, Blocked · Carpentry")
    }
}
