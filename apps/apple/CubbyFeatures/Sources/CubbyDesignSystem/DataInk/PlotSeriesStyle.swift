import CubbyKitCore
import SwiftUI

/// The token a plot series draws in, named so a test can hold it to the web case for case.
/// Mirrors `resolvePlotSeriesStyle` in `apps/web/src/lib/chart-theme.ts`.
nonisolated package enum PlotInk: Hashable, Sendable {
    /// `--chart-gap` (`--chart-neutral`, the neutral status hue): money no category explains.
    case gap
    /// `--chart-remainder`: the neutral hue 60% over the card, for the folded `Other` bucket.
    case remainder
    /// `--foreground-strong`: a total drawn over its parts.
    case rollup
    case positive
    case destructive
    case neutral
    /// `--chart-(n + 1)`, the shared categorical ramp.
    case category(Int)
    /// `--chart-(n + 1)` at 50% over the card.
    case fadedCategory(Int)

    @MainActor package var color: Color {
        switch self {
        case .gap, .neutral: CubbyTokens.neutralStatus
        case .remainder: CubbyTokens.neutralStatus.mix(with: CubbyTokens.surface, by: 0.4)
        case .rollup: CubbyTokens.foreground
        case .positive: CubbyTokens.positive
        case .destructive: CubbyTokens.destructive
        case .category(let index): CubbyTokens.categoryRamp[index]
        case .fadedCategory(let index):
            CubbyTokens.categoryRamp[index].mix(with: CubbyTokens.surface, by: 0.5)
        }
    }
}

/// How one plot series looks: its ink, and a hatch when the amount is unreconciled.
nonisolated package struct PlotSeriesStyle: Hashable, Sendable {
    package enum Pattern: Hashable, Sendable { case hatch }

    package let ink: PlotInk
    package let pattern: Pattern?

    package nonisolated init(ink: PlotInk, pattern: Pattern? = nil) {
        self.ink = ink
        self.pattern = pattern
    }

    @MainActor package var color: Color { ink.color }

    /// Swift Charts has no decal fill, so a hatched mark draws lighter and its legend swatch
    /// carries the hatch (`ChartSwatch`).
    package var markOpacity: Double { pattern == nil ? 1 : 0.55 }

    /// Role first (unresolved, other, rollup), then the semantic tone, then the rank's place on
    /// the categorical ramp. An unknown role or tone from a newer server falls through.
    package nonisolated static func resolve(
        role: PlotSeriesRole, rank: Int, tone: PlotSemanticTone?
    ) -> PlotSeriesStyle {
        switch role {
        case .unresolved: return PlotSeriesStyle(ink: .gap, pattern: .hatch)
        case .other: return PlotSeriesStyle(ink: .remainder)
        case .rollup: return PlotSeriesStyle(ink: .rollup)
        case .named, .unrecognized: break
        }
        switch tone {
        case .positive: return PlotSeriesStyle(ink: .positive)
        case .destructive: return PlotSeriesStyle(ink: .destructive)
        case .neutral: return PlotSeriesStyle(ink: .neutral)
        case .sleepDeep: return PlotSeriesStyle(ink: .category(5))
        case .sleepRem: return PlotSeriesStyle(ink: .category(6))
        case .sleepCore: return PlotSeriesStyle(ink: .category(0))
        case .sleepUnspecified: return PlotSeriesStyle(ink: .fadedCategory(5))
        case .sleepAwake: return PlotSeriesStyle(ink: .category(2))
        case .unrecognized, nil: break
        }
        let count = 8
        return PlotSeriesStyle(ink: .category(((rank % count) + count) % count))
    }
}

/// The one legend key: a dot for a plot series, a hatched square for an unreconciled one, and a
/// filled square for a plain colour, such as a part of an `AllocationBar`.
package struct ChartSwatch: View {
    private enum Mark { case dot, square, hatch }

    private let color: Color
    private let mark: Mark
    @ScaledMetric(relativeTo: .caption) private var side: CGFloat = 9

    package init(style: PlotSeriesStyle) {
        color = style.color
        mark = style.pattern == .hatch ? .hatch : .dot
    }

    package init(color: Color) {
        self.color = color
        mark = .square
    }

    package var body: some View {
        Group {
            switch mark {
            case .dot: Circle().fill(color)
            // token-ok: micro-geometry corner radius smaller than chip token
            case .square: RoundedRectangle(cornerRadius: 2, style: .continuous).fill(color)
            case .hatch:
                Canvas { context, size in
                    let rect = CGRect(origin: .zero, size: size)
                    context.fill(Path(rect), with: .color(color.opacity(0.25)))
                    var hatch = Path()
                    var x = -size.height
                    while x < size.width {
                        hatch.move(to: CGPoint(x: x, y: size.height))
                        hatch.addLine(to: CGPoint(x: x + size.height, y: 0))
                        x += 3
                    }
                    context.stroke(hatch, with: .color(color), lineWidth: 1)
                    context.stroke(Path(rect), with: .color(color), lineWidth: 1)
                }
                // token-ok: micro-geometry corner radius smaller than chip token
                .clipShape(RoundedRectangle(cornerRadius: 2))
            }
        }
        .frame(width: side, height: side)
        .accessibilityHidden(true)
    }
}
