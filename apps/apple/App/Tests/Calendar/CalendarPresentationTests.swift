import CubbyAppCore
import CubbyKit
import Foundation
import Testing

@testable import CubbyCalendar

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

    @Test func multiDayEventsDoNotEmitPerDayMarksWhileSingleDayEventsDo() {
        let model = CalendarModel(
            client: AppModel.preview(signedIn: true).client, period: .week, householdDay: { 0 })
        let multiDay = CalendarEntry(
            key: "event:EVT-1001", kind: .event, recordID: "EVT-1001", title: "Synthetic trip",
            start: 0, end: 3)
        let singleDay = CalendarEntry(
            key: "event:EVT-1002", kind: .event, recordID: "EVT-1002", title: "Synthetic call",
            start: 1, end: 2)
        let window = CalendarWindow(
            range: DayRange(start: 0, end: 4),
            entries: [multiDay, singleDay],
            days: [
                0: CalendarDay(itemKeys: [multiDay.key]),
                1: CalendarDay(itemKeys: [multiDay.key, singleDay.key]),
                2: CalendarDay(itemKeys: [multiDay.key]),
            ])

        #expect(window.marks(on: 0, model: model).isEmpty)
        #expect(window.marks(on: 1, model: model) == [.event(nil)])
        #expect(window.marks(on: 2, model: model).isEmpty)
    }

    @Test func backToBackMutationsDoNotDropCalendarRefreshWhenUsingEntityRevision() async {
        let appModel = AppModel.preview(signedIn: true)
        let calendarModel = CalendarModel(client: appModel.client, period: .week)
        let keys = calendarModel.refreshKeys
        let catchUp = ScreenCatchUp()
        var reloads = 0

        await EntityChangeReloadStep.run(
            catchUp: catchUp, keys: keys, revision: appModel.entityRevision(of: keys), ready: true
        ) {
            reloads += 1
        }
        #expect(reloads == 0)

        // A calendar-relevant write immediately followed by an unrelated write overwrites
        // `entityMutationKeys`, but `entityRevision(of:)` still advances.
        appModel.recordEntityMutation(keys: [.meal])
        appModel.recordEntityMutation(keys: [.product])
        #expect(appModel.entityMutationKeys == [.product])

        await EntityChangeReloadStep.run(
            catchUp: catchUp, keys: keys, revision: appModel.entityRevision(of: keys), ready: true
        ) {
            reloads += 1
        }
        #expect(reloads == 1)
    }
}
