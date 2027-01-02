import CubbyAppCore
import CubbyAppServices
import CubbyKit
import Foundation
import Observation

/// One `diary.week` slice: its seven day summaries plus the server-computed weekly insights.
struct DiaryWeekPayload: Sendable {
    let days: [DiaryWeekDaySummary]
    let insights: DiaryWeekInsights?
}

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
        @MainActor @Sendable (_ personID: String, _ start: String) async throws -> DiaryWeekPayload

    private(set) var personID: String
    private(set) var span: Span
    /// Any day inside the period shown.
    private(set) var anchor: String
    private(set) var days: [String: DiaryWeekDaySummary] = [:]
    private(set) var insightsByWeek: [String: DiaryWeekInsights] = [:]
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
            return DiaryWeekPayload(
                days: out.days.map(NutritionDiaryModel.weekDay(from:)),
                insights: out.insights)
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

    /// Server-computed insights when viewing a single week.
    var weekInsights: DiaryWeekInsights? {
        span == .week ? weekStarts.first.flatMap { insightsByWeek[$0] } : nil
    }

    func trend(_ nutrient: DiaryNutrient) -> NutrientTrend { NutrientTrend(nutrient, days: loadedDays) }

    func macroTrend(for nutrient: DiaryNutrient, weekStart: String) -> DiaryWeekMacroTrend? {
        insightsByWeek[weekStart]?.macroTrends.first { $0.nutrient.rawValue == nutrient.rawValue }
    }

    func periodAverage(for nutrient: DiaryNutrient) -> DisplayedMacroAverage {
        if span == .week, let start = weekStarts.first,
            let server = macroTrend(for: nutrient, weekStart: start)
        {
            return DisplayedMacroAverage(server: server)
        }
        return DisplayedMacroAverage(monthNutrient: nutrient, days: loadedDays)
    }

    func contributors(for basis: DiaryIntakeBasis) -> DisplayedContributors {
        if span == .week {
            guard let server = weekInsights else { return .empty }
            return DisplayedContributors(
                server: basis == .actual ? server.contributors.actual : server.contributors.projected)
        }
        let slices = weekStarts.compactMap { start -> DisplayedContributors.WeekSlice? in
            guard let server = insightsByWeek[start] else { return nil }
            return DisplayedContributors.WeekSlice(
                dates: DiaryWeekMath.days(from: start),
                contributors: basis == .actual ? server.contributors.actual : server.contributors.projected)
        }
        var gapCountByDate: [String: Int] = [:]
        for day in loadedDays {
            if let count = basis == .actual ? day.actualGapCount : day.projectedGapCount {
                gapCountByDate[day.date] = count
            }
        }
        return DisplayedContributors(
            merging: slices, allowedDates: Set(dates), gapCountByDate: gapCountByDate)
    }

    /// Switches period or person and reads what that needs.
    func show(span nextSpan: Span, personID nextPerson: String) async {
        if nextPerson != personID {
            personID = nextPerson
            // Another person's figures must not stay on screen while theirs load.
            days = [:]
            insightsByWeek = [:]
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
        await withTaskGroup(of: (String, Result<DiaryWeekPayload, any Error>).self) { group in
            for start in weekStarts {
                group.addTask {
                    do { return (start, .success(try await readWeek(person, start))) } catch {
                        return (start, .failure(error))
                    }
                }
            }
            for await (start, result) in group {
                guard current == generation, !Task.isCancelled else { continue }
                switch result {
                case .success(let payload):
                    for day in payload.days { days[day.date] = day }
                    if let insights = payload.insights {
                        insightsByWeek[start] = insights
                    }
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
