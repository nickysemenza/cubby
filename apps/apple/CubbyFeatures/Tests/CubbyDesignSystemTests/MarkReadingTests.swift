import CubbyKitCore
import Foundation
import Testing

@testable import CubbyDesignSystem

@Suite("Reading marks")
struct MarkSelectionTests {
    private let ids = ["a", "b", "c"]

    @Test func pointerExitRestoresUnlessLocked() {
        var selection = MarkSelection()
        selection.preview("b")
        #expect(selection.active == "b")
        selection.preview(nil)
        #expect(selection.active == nil)
        selection.toggle("b")
        selection.preview("c")
        selection.preview(nil)
        #expect(selection.active == "b")
        selection.toggle("b")
        #expect(selection.active == nil)
    }

    @Test func steppingStartsAtTheNewestAndStopsAtTheEnds() {
        var selection = MarkSelection()
        selection.step(-1, in: ids)
        #expect(selection.locked == "c")
        selection.step(1, in: ids)
        #expect(selection.locked == "c")
        selection.step(-5, in: ids)
        #expect(selection.locked == "a")
        selection.step(1, in: [])
        #expect(selection.locked == "a")
    }

    @Test func aLockSurvivesARefreshThatKeepsItsMark() {
        var selection = MarkSelection(locked: "b")
        selection.prune(to: ["b", "c", "d"])
        #expect(selection.locked == "b")
        selection.prune(to: ["c", "d"])
        #expect(selection.active == nil)
    }
}

@Suite("Mark geometry")
struct MarkGeometryTests {
    @Test func framesFillTheWidthAndSkipEmptyWeights() {
        let frames = MarkGeometry.frames(weights: [1, 0, 3, .nan, -2], width: 102, gap: 2)
        #expect(frames[0] == 0...25)
        #expect(frames[2] == 27...102)
        #expect(frames[1].lowerBound == frames[1].upperBound)
        #expect(frames[3].lowerBound == frames[3].upperBound)
        #expect(MarkGeometry.index(at: 25.5, in: frames) == 0)
        #expect(MarkGeometry.index(at: 500, in: frames) == 2)
        #expect(MarkGeometry.index(at: 5, in: []) == nil)
    }

    @Test(arguments: [(-4.0, 0), (0.0, 0), (49.9, 1), (50.0, 2), (100.0, 3), (140.0, 3)])
    func bucketsClampToTheEnds(x: Double, expected: Int) {
        #expect(MarkGeometry.bucket(at: x, count: 4, width: 100) == expected)
    }

    @Test func noBucketWithoutPointsOrWidth() {
        #expect(MarkGeometry.bucket(at: 1, count: 0, width: 100) == nil)
        #expect(MarkGeometry.bucket(at: 1, count: 4, width: 0) == nil)
    }
}

@Suite("Period series")
struct PeriodSeriesTests {
    private func points(_ values: [Double?]) -> [PeriodPoint] {
        values.enumerated().map {
            PeriodPoint(id: "\($0.offset)", label: "\($0.offset)", value: $0.element, valueText: "")
        }
    }

    @Test func totalsKeepZeroAndObservationsFitTheirRange() {
        #expect(PeriodSeries.domain(points([5, 10]), mark: .bar) == 0...10)
        #expect(PeriodSeries.domain(points([-5, 10]), mark: .bar) == -5...10)
        #expect(PeriodSeries.domain(points([0, 0]), mark: .bar) == 0...1)
        #expect(PeriodSeries.domain(points([2]), mark: .bar, reference: 8) == 0...8)
        #expect(PeriodSeries.domain(points([nil]), mark: .line) == 0...1)
        #expect(!PeriodSeries.domain(points([50, 60]), mark: .line).contains(0))
    }

    @Test func aGapBreaksTheLineAndZeroDoesNot() {
        let runs = PeriodSeries.runs(points([1, 0, nil, 3]))
        #expect(runs.map { $0.map(\.id) } == [["0", "1"], ["3"]])
        #expect(PeriodSeries.average(points([1, 0, nil, 5])) == 2)
        #expect(PeriodSeries.average(points([nil, 4])) == nil)
    }

    @Test func moneyThatCancelsComesToZero() {
        let cancelling = points([0.1, 0.2, nil, -0.3])
        #expect(PeriodSeries.total(cancelling) == 0)
        #expect(PlotAdapter.format(PeriodSeries.total(cancelling) * 100, unit: .currencyCents) == "$0")
        #expect(PeriodSeries.average(cancelling) == 0)
        #expect(PeriodSeries.total(points([0.1, 0.2])) == 0.3)
        #expect(PeriodSeries.total([]) == 0)
    }

    @Test func edgeLabelsPeakAndSettledAverage() {
        #expect(PeriodSeries.axisEdgeLabels(points([1])) == nil)
        #expect(
            PeriodSeries.axisEdgeLabels(points([1, 2, 3]))
                == PeriodSeries.AxisEdgeLabels(start: "0", mid: nil, end: "2")
        )
        #expect(
            PeriodSeries.axisEdgeLabels(
                points([1, 2, 3, 4, 5, 6, 7]), partialEndLabel: "Today"
            ) == PeriodSeries.AxisEdgeLabels(start: "0", mid: "3", end: "Today")
        )
        #expect(PeriodSeries.peak(points([2, nil, 9, 4]))?.id == "2")
        #expect(PeriodSeries.peak(points([nil])) == nil)
        #expect(PeriodSeries.settledAverage(points([4, 6, 0]), excludeLast: true) == 5)
        #expect(PeriodSeries.settledAverage(points([4, 6]), excludeLast: true) == 5)
    }
}

@Suite("Score and share wording")
struct ScoreWordingTests {
    private struct PointsVector: Decodable {
        struct Case: Decodable {
            let weight: Double
            let totalWeight: Double
            let out: String
        }
        let points: [Case]
    }

    /// Web runs the same vector in `score-contribution.unit.test.tsx`.
    @Test func pointsMatchTheSharedVector() throws {
        let root = (0..<6).reduce(URL(filePath: #filePath)) { url, _ in url.deletingLastPathComponent() }
        let vector = try JSONDecoder().decode(
            PointsVector.self,
            from: Data(contentsOf: root.appending(path: "packages/schemas/golden-vectors/score-points.json")))
        #expect(!vector.points.isEmpty)
        for item in vector.points {
            let share = ScorePoints.share(weight: item.weight, totalWeight: item.totalWeight)
            #expect(ScorePoints.text(share) == item.out)
        }
    }

    @Test func contributionsShareTheCountedChecks() {
        #expect(ScorePoints.contribution(.pass, weight: 1, totalWeight: 4) == "+25")
        #expect(ScorePoints.contribution(.gap, weight: 1, totalWeight: 4) == "0/25")
        #expect(ScorePoints.contribution(.exempt, weight: 1, totalWeight: 4) == "Exempt")
        #expect(ScorePoints.contribution(nil, weight: 1, totalWeight: 4) == "—")
        #expect(ScorePoints.contribution(nil, weight: 0, totalWeight: 10) == "Clean")
        #expect(ScorePoints.contribution(.defect, weight: 0, totalWeight: 10) == "Problem")
        #expect(ScorePoints.contribution(.essentialGap, weight: 3, totalWeight: 10) == "0/30")
        #expect(ScorePoints.contribution(.pass, weight: 2, totalWeight: 10) == "+20")
        #expect(ScorePoints.share(weight: 1, totalWeight: 0) == 0)
    }

    @Test func aSliverIsNeverNothing() {
        #expect(AllocationBar.share(1, of: 1000) == "<1%")
        #expect(AllocationBar.share(0, of: 1000) == "0%")
        #expect(AllocationBar.share(1, of: 0) == "0%")
        #expect(AllocationBar.share(1, of: 3) == "33%")
    }

    @Test func rankedRowsShareAZero() {
        #expect(RankedBarRow.domain([3, 9]) == 0...9)
        #expect(RankedBarRow.domain([-3, 9]) == -3...9)
        #expect(RankedBarRow.domain([]) == 0...1)
    }
}
