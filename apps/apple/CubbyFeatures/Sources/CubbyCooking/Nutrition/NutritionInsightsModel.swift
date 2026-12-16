import CubbyAppCore
import CubbyAppServices
import CubbyKit
import Foundation
import Observation

/// Loads `diary.week` for one person over a week or a month. Each call covers seven days, so a month is
/// several reads; a week that fails stays unknown and never reads as empty.
@MainActor
@Observable
final class NutritionInsightsModel {
    enum Span: Hashable {
        case week
        case month
    }

    typealias WeekReader =
        @MainActor @Sendable (_ personID: String, _ start: String) async throws -> [DiaryWeekDaySummary]

    private(set) var personID: String
    private(set) var span: Span
    /// Any day inside the period shown.
    private(set) var anchor: String
    private(set) var days: [String: DiaryWeekDaySummary] = [:]
    private(set) var isLoading = false
    private(set) var failure: String?

    private let readWeek: WeekReader
    private let firstWeekday: Int
    private var generation = 0

    init(
        personID: String, anchor: String, span: Span = .week,
        firstWeekday: Int = Calendar.current.firstWeekday, readWeek: @escaping WeekReader
    ) {
        self.personID = personID
        self.anchor = anchor
        self.span = span
        self.firstWeekday = firstWeekday
        self.readWeek = readWeek
    }

    convenience init(personID: String, anchor: String, span: Span, client: CubbyClient) {
        self.init(personID: personID, anchor: anchor, span: span) { person, start in
            let out = try await client.diaryWeek(
                DiaryWeekInput(ledgerPartyId: person, from: PlainDate(rawValue: start)))
            return out.days.map(NutritionDiaryModel.weekDay(from:))
        }
    }

    var weekStarts: [String] {
        switch span {
        case .week: DiaryWeekMath.weekStart(for: anchor, firstWeekday: firstWeekday).map { [$0] } ?? []
        case .month: DiaryMonthMath.weekStarts(inMonthOf: anchor, firstWeekday: firstWeekday)
        }
    }

    /// The dates the period covers: seven, or the days of the month without its neighbours.
    var dates: [String] {
        switch span {
        case .week: weekStarts.flatMap(DiaryWeekMath.days(from:))
        case .month: DiaryMonthMath.days(inMonthOf: anchor)
        }
    }

    var loadedDays: [DiaryWeekDaySummary] { dates.compactMap { days[$0] } }

    func trend(_ nutrient: DiaryNutrient) -> NutrientTrend { NutrientTrend(nutrient, days: loadedDays) }

    /// Switches period or person and reads what that needs.
    func show(span nextSpan: Span, personID nextPerson: String) async {
        if nextPerson != personID {
            personID = nextPerson
            // Another person's figures must not stay on screen while theirs load.
            days = [:]
        }
        span = nextSpan
        await load()
    }

    /// Moves one week or one month.
    func shift(by offset: Int) async {
        let moved =
            switch span {
            case .week: NutritionFormat.shiftDay(anchor, by: offset * 7)
            case .month: DiaryMonthMath.shiftMonth(anchor, by: offset)
            }
        guard let moved else { return }
        anchor = moved
        await load()
    }

    func load() async {
        generation += 1
        let current = generation
        isLoading = true
        failure = nil
        let person = personID
        let readWeek = readWeek
        var message: String?
        await withTaskGroup(of: Result<[DiaryWeekDaySummary], any Error>.self) { group in
            for start in weekStarts {
                group.addTask {
                    do { return .success(try await readWeek(person, start)) } catch { return .failure(error) }
                }
            }
            for await result in group {
                guard current == generation, !Task.isCancelled else { continue }
                switch result {
                case .success(let loaded):
                    for day in loaded { days[day.date] = day }
                case .failure(let error):
                    guard !(error is CancellationError) else { continue }
                    message = error.userMessage
                    Diagnostics.report(error, context: "nutrition.insights.week")
                }
            }
        }
        guard current == generation else { return }
        isLoading = false
        failure = message
    }
}
