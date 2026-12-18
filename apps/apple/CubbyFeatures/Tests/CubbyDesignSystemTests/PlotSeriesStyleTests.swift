import CubbyKitCore
import Testing

@testable import CubbyDesignSystem

/// Native must colour a plot series exactly as web `resolvePlotSeriesStyle`
/// (`apps/web/src/lib/chart-theme.ts`) does, case for case.
@Suite("Plot series style parity")
struct PlotSeriesStyleTests {
    private func style(_ role: PlotSeriesRole, rank: Int = 0, tone: PlotSemanticTone? = nil)
        -> PlotSeriesStyle
    {
        .resolve(role: role, rank: rank, tone: tone)
    }

    @Test func rolesWinOverTonesAndRank() {
        // `--chart-gap` with the hatch decal.
        #expect(style(.unresolved, rank: 3, tone: .positive) == PlotSeriesStyle(ink: .gap, pattern: .hatch))
        // `--chart-remainder`.
        #expect(style(.other, rank: 3, tone: .positive) == PlotSeriesStyle(ink: .remainder))
        // `foregroundStrong`.
        #expect(style(.rollup, rank: 3, tone: .positive) == PlotSeriesStyle(ink: .rollup))
    }

    @Test(arguments: [
        (PlotSemanticTone.positive, PlotInk.positive),
        (.destructive, .destructive),
        (.neutral, .neutral),
        // `--chart-6`, `--chart-7`, `--chart-1`, `--chart-3`.
        (.sleepDeep, .category(5)),
        (.sleepRem, .category(6)),
        (.sleepCore, .category(0)),
        (.sleepAwake, .category(2)),
        // `color-mix(in oklab, var(--chart-6) 50%, var(--card))`.
        (.sleepUnspecified, .fadedCategory(5)),
    ])
    func everySemanticToneMatchesTheWeb(tone: PlotSemanticTone, ink: PlotInk) {
        #expect(style(.named, rank: 4, tone: tone) == PlotSeriesStyle(ink: ink))
    }

    @Test func everyKnownToneIsCovered() {
        // A new server tone must get a native mapping (and a row above) before it ships.
        #expect(PlotSemanticTone.allCases.count == 8)
        #expect(PlotSeriesRole.allCases.count == 4)
    }

    @Test func untonedSeriesCycleTheEightColourRamp() {
        #expect(style(.named, rank: 0) == PlotSeriesStyle(ink: .category(0)))
        #expect(style(.named, rank: 7) == PlotSeriesStyle(ink: .category(7)))
        #expect(style(.named, rank: 8) == PlotSeriesStyle(ink: .category(0)))
        #expect(style(.named, rank: 19) == PlotSeriesStyle(ink: .category(3)))
        #expect(style(.named, rank: -1) == PlotSeriesStyle(ink: .category(7)))
    }

    @Test func valuesFromANewerServerFallThroughInsteadOfFailing() {
        #expect(style(.unrecognized("future_role"), rank: 2) == PlotSeriesStyle(ink: .category(2)))
        #expect(
            style(.named, rank: 1, tone: .unrecognized("sleep_nap")) == PlotSeriesStyle(ink: .category(1)))
        #expect(
            style(.unrecognized("future_role"), rank: 2, tone: .destructive)
                == PlotSeriesStyle(ink: .destructive))
    }

    @Test func onlyAHatchedSeriesDrawsLighter() {
        #expect(style(.unresolved).markOpacity < 1)
        #expect(style(.other).markOpacity == 1)
        #expect(style(.named, tone: .sleepDeep).markOpacity == 1)
    }
}
