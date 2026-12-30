import CubbyAPI
import CubbyAPISupport
import SwiftUI

#if os(iOS)
    import UIKit
#endif

/// The shades of one color, already resolved by the server. When `drawing` is set it renders a
/// miniature clear, rainbow, multi-segment or patterned swatch; otherwise one shade fills the
/// swatch, two split it in halves, an unknown shade is a dashed outline and three or more colors
/// draw nothing. Decorative: the color's name always sits beside it, so VoiceOver skips it.
package struct ColorSwatch: View {
    package enum Size: Sendable {
        /// A dot beside caption text: pills, filter chips and rows whose photo shows the color.
        case small
        /// A tile in tables and records.
        case medium
        /// The shade being edited.
        case large

        fileprivate var side: CGFloat {
            switch self {
            case .small: 12
            case .medium: 22
            case .large: 40
            }
        }

        fileprivate var cornerRadius: CGFloat {
            switch self {
            case .small: .infinity
            case .medium: CubbyTokens.Radius.chip
            case .large: CubbyTokens.Radius.control
            }
        }

        fileprivate var clearCells: Int {
            switch self {
            case .small: 3
            case .medium, .large: 4
            }
        }

        fileprivate var stripeCount: Int {
            switch self {
            case .small: 4
            case .medium: 6
            case .large: 8
            }
        }

        fileprivate var plaidCount: Int {
            switch self {
            case .small: 3
            case .medium: 4
            case .large: 6
            }
        }

        fileprivate var dotsCount: Int {
            switch self {
            case .small: 2
            case .medium: 3
            case .large: 4
            }
        }

        fileprivate var snakeCount: Int {
            switch self {
            case .small: 2
            case .medium: 3
            case .large: 4
            }
        }

        fileprivate var leopardPoints: [CGPoint] {
            switch self {
            case .small:
                [CGPoint(x: 3.5, y: 4), CGPoint(x: 8.5, y: 8)]
            case .medium:
                [
                    CGPoint(x: 5, y: 5), CGPoint(x: 15, y: 4), CGPoint(x: 10, y: 12),
                    CGPoint(x: 19, y: 13), CGPoint(x: 4, y: 18), CGPoint(x: 14, y: 20),
                ]
            case .large:
                [
                    CGPoint(x: 7, y: 7), CGPoint(x: 20, y: 6), CGPoint(x: 33, y: 9),
                    CGPoint(x: 13, y: 18), CGPoint(x: 27, y: 20), CGPoint(x: 37, y: 24),
                    CGPoint(x: 5, y: 29), CGPoint(x: 18, y: 32), CGPoint(x: 31, y: 35),
                ]
            }
        }

        fileprivate var leopardRadius: CGFloat {
            switch self {
            case .small: 1.9
            case .medium: 2.6
            case .large: 3.6
            }
        }
    }

    enum Content: Equatable, Sendable {
        case none
        case dashed
        case solid(Color)
        case split(Color, Color)
        case clear
        case rainbow
        case segments([Color])
        case stripe(Color, Color)
        case plaid(Color, Color)
        case dots(Color, Color)
        case leopard(Color, Color)
        case snake(Color, Color)
    }

    let content: Content
    private let size: Size
    @ScaledMetric private var side: CGFloat

    package init(_ color: ProductColorFact, size: Size = .medium) {
        self.init(
            content: Self.resolve(
                drawing: color.resolvedDrawing, pattern: color.pattern, hexes: color.hexes),
            size: size)
    }

    /// Shades that are not a finished fact yet, such as a family's standard shade or a draft.
    package init(hexes: [ProductSwatchHex], size: Size = .medium) {
        self.init(content: Self.resolveFlat(hexes: hexes, isMany: false), size: size)
    }

    private init(content: Content, size: Size) {
        self.content = content
        self.size = size
        _side = ScaledMetric(wrappedValue: size.side, relativeTo: .body)
    }

    static func resolve(
        drawing: ProductColorDrawing?, pattern: ProductColorFactPattern, hexes: [ProductSwatchHex]
    ) -> Content {
        if let drawing, let resolved = resolveDrawing(drawing) {
            return resolved
        }
        return resolveFlat(hexes: hexes, isMany: pattern == .many)
    }

    private static func resolveDrawing(_ drawing: ProductColorDrawing) -> Content? {
        switch drawing.kind {
        case .clear:
            return .clear
        case .rainbow:
            return .rainbow
        case .segments:
            let shades = drawing.hexes.prefix(4).compactMap(Color.init(swatchHex:))
            return shades.count >= 2 ? .segments(shades) : nil
        case .stripe:
            guard let pair = shadePair(in: drawing.hexes) else { return nil }
            return .stripe(pair.0, pair.1)
        case .plaid:
            guard let pair = shadePair(in: drawing.hexes) else { return nil }
            return .plaid(pair.0, pair.1)
        case .dots:
            guard let pair = shadePair(in: drawing.hexes) else { return nil }
            return .dots(pair.0, pair.1)
        case .leopard:
            guard let pair = shadePair(in: drawing.hexes) else { return nil }
            return .leopard(pair.0, pair.1)
        case .snake:
            guard let pair = shadePair(in: drawing.hexes) else { return nil }
            return .snake(pair.0, pair.1)
        case .unrecognized:
            return nil
        }
    }

    private static func shadePair(in hexes: [ProductSwatchHex]) -> (Color, Color)? {
        let shades = hexes.prefix(2).compactMap(Color.init(swatchHex:))
        guard shades.count == 2 else { return nil }
        return (shades[0], shades[1])
    }

    private static func resolveFlat(hexes: [ProductSwatchHex], isMany: Bool) -> Content {
        guard !isMany else { return .none }
        let shades = hexes.prefix(2).compactMap(Color.init(swatchHex:))
        switch shades.count {
        case 0: return .dashed
        case 1: return .solid(shades[0])
        default: return .split(shades[0], shades[1])
        }
    }

    package var body: some View {
        if content != .none {
            let shape = RoundedRectangle(
                cornerRadius: min(size.cornerRadius, side / 2), style: .circular)
            let isDashed = content == .dashed
            swatchFill
                .frame(width: side, height: side)
                .clipShape(shape)
                .overlay {
                    shape.strokeBorder(
                        isDashed ? CubbyTokens.inputBorder : CubbyTokens.hairlineStrong,
                        style: StrokeStyle(
                            lineWidth: CubbyTokens.hairlineWidth, dash: isDashed ? [3, 2] : []))
                }
                .accessibilityHidden(true)
        }
    }

    @ViewBuilder
    private var swatchFill: some View {
        switch content {
        case .none, .dashed:
            Color.clear
        case .solid(let color):
            color
        case .split(let first, let second):
            HStack(spacing: 0) {
                first
                second
            }
        case .clear:
            ClearSwatchCanvas(size: size)
        case .rainbow, .segments, .stripe, .plaid, .dots, .leopard, .snake:
            PatternSwatchCanvas(content: content, size: size)
        }
    }
}

private enum SwatchPalette {
    static let rainbow: [Color] = [
        Color(hex: 0xD8453E),  // token-ok: fixed rainbow swatch wedge (red)
        Color(hex: 0xE98A35),  // token-ok: fixed rainbow swatch wedge (orange)
        Color(hex: 0xEBC53C),  // token-ok: fixed rainbow swatch wedge (yellow)
        Color(hex: 0x58A65C),  // token-ok: fixed rainbow swatch wedge (green)
        Color(hex: 0x4583C4),  // token-ok: fixed rainbow swatch wedge (blue)
        Color(hex: 0x8759B0),  // token-ok: fixed rainbow swatch wedge (purple)
    ]
    static let clearLightBase = Color(hex: 0xFFFFFF)  // token-ok: clear swatch light cell
    static let clearLightCheck = Color(hex: 0xC9CDD3)  // token-ok: clear swatch shaded cell
    // token-ok: clear swatch light cell in dark mode
    static let clearDarkBase = Color(hex: 0xE9EBEE)
    // token-ok: clear swatch shaded cell in dark mode
    static let clearDarkCheck = Color(hex: 0xA9AEB6)
    static let leopardCenter = Color(hex: 0xA8682F)  // token-ok: leopard rosette center fill
    static let snakeSecondaryScale = Color(hex: 0x8D6238)  // token-ok: snake alternating scale fill
}

private struct ClearSwatchCanvas: View {
    let size: ColorSwatch.Size
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        Canvas { context, canvasSize in
            let side = min(canvasSize.width, canvasSize.height)
            let count = size.clearCells
            let cell = side / CGFloat(count)
            let base =
                colorScheme == .dark ? SwatchPalette.clearDarkBase : SwatchPalette.clearLightBase
            let check =
                colorScheme == .dark ? SwatchPalette.clearDarkCheck : SwatchPalette.clearLightCheck
            context.fill(Path(CGRect(origin: .zero, size: canvasSize)), with: .color(base))
            var squares = Path()
            for row in 0..<count {
                for col in 0..<count where !(row + col).isMultiple(of: 2) {
                    squares.addRect(
                        CGRect(
                            x: CGFloat(col) * cell, y: CGFloat(row) * cell,
                            width: cell, height: cell))
                }
            }
            context.fill(squares, with: .color(check))
        }
    }
}

private struct PatternSwatchCanvas: View {
    let content: ColorSwatch.Content
    let size: ColorSwatch.Size

    var body: some View {
        Canvas { context, canvasSize in
            let side = min(canvasSize.width, canvasSize.height)
            let bounds = CGRect(origin: .zero, size: canvasSize)
            switch content {
            case .rainbow:
                drawRainbow(in: &context, side: side)
            case .segments(let colors):
                drawSegments(colors, in: &context, side: side)
            case .stripe(let base, let accent):
                drawStripe(base: base, accent: accent, in: &context, bounds: bounds, side: side)
            case .plaid(let base, let accent):
                drawPlaid(base: base, accent: accent, in: &context, bounds: bounds, side: side)
            case .dots(let base, let dot):
                drawDots(base: base, dot: dot, in: &context, bounds: bounds, side: side)
            case .leopard(let base, let spot):
                drawLeopard(base: base, spot: spot, in: &context, bounds: bounds, side: side)
            case .snake(let base, let scaleColor):
                drawSnake(base: base, scaleColor: scaleColor, in: &context, bounds: bounds, side: side)
            case .none, .dashed, .solid, .split, .clear:
                break
            }
        }
    }

    private func drawRainbow(in context: inout GraphicsContext, side: CGFloat) {
        let mid = side / 2
        let center = CGPoint(x: mid, y: mid)
        for (index, color) in SwatchPalette.rainbow.enumerated() {
            let start = Double(index * 60 - 90) * .pi / 180
            let end = Double(index * 60 - 29) * .pi / 180
            var wedge = Path()
            wedge.move(to: center)
            wedge.addLine(to: CGPoint(x: mid + side * cos(start), y: mid + side * sin(start)))
            wedge.addLine(to: CGPoint(x: mid + side * cos(end), y: mid + side * sin(end)))
            wedge.closeSubpath()
            context.fill(wedge, with: .color(color))
        }
    }

    private func drawSegments(_ colors: [Color], in context: inout GraphicsContext, side: CGFloat) {
        let barWidth = side / CGFloat(colors.count)
        for (index, color) in colors.enumerated() {
            let rect = CGRect(
                x: barWidth * CGFloat(index), y: 0, width: barWidth + 0.3, height: side)
            context.fill(Path(rect), with: .color(color))
        }
    }

    private func drawStripe(
        base: Color, accent: Color, in context: inout GraphicsContext, bounds: CGRect, side: CGFloat
    ) {
        context.fill(Path(bounds), with: .color(base))
        let count = size.stripeCount
        let step = side / CGFloat(count)
        let band = step * 1.1
        var stripes = Path()
        for index in stride(from: -count, to: count, by: 2) {
            let startX = CGFloat(index) * step
            stripes.move(to: CGPoint(x: startX, y: side))
            stripes.addLine(to: CGPoint(x: startX + side, y: 0))
            stripes.addLine(to: CGPoint(x: startX + side + band, y: 0))
            stripes.addLine(to: CGPoint(x: startX + band, y: side))
            stripes.closeSubpath()
        }
        context.fill(stripes, with: .color(accent))
    }

    private func drawPlaid(
        base: Color, accent: Color, in context: inout GraphicsContext, bounds: CGRect, side: CGFloat
    ) {
        context.fill(Path(bounds), with: .color(base))
        let count = size.plaidCount
        let step = side / CGFloat(count)
        let band = step * 0.7
        let tint = accent.opacity(0.55)
        for index in stride(from: 1, to: count, by: 2) {
            let offset = CGFloat(index) * step
            context.fill(
                Path(CGRect(x: offset, y: 0, width: band, height: side)), with: .color(tint))
            context.fill(
                Path(CGRect(x: 0, y: offset, width: side, height: band)), with: .color(tint))
        }
    }

    private func drawDots(
        base: Color, dot: Color, in context: inout GraphicsContext, bounds: CGRect, side: CGFloat
    ) {
        context.fill(Path(bounds), with: .color(base))
        let count = size.dotsCount
        let step = side / CGFloat(count)
        let radius = step * 0.25
        var dots = Path()
        for row in 0..<count {
            let rowOffset: CGFloat = row.isMultiple(of: 2) ? 0.5 : 0
            let cy = (CGFloat(row) + 0.5) * step
            for col in 0...count {
                let cx = (CGFloat(col) + rowOffset) * step
                dots.addEllipse(
                    in: CGRect(
                        x: cx - radius, y: cy - radius, width: radius * 2, height: radius * 2))
            }
        }
        context.fill(dots, with: .color(dot))
    }

    private func drawLeopard(
        base: Color, spot: Color, in context: inout GraphicsContext, bounds: CGRect, side: CGFloat
    ) {
        context.fill(Path(bounds), with: .color(base))
        let scale = side / size.side
        let radius = size.leopardRadius * scale
        let circle = Path(
            ellipseIn: CGRect(x: -radius, y: -radius, width: radius * 2, height: radius * 2))
        let strokeStyle = StrokeStyle(
            lineWidth: radius * 0.75, dash: [radius * 1.9, radius * 0.7])
        for (index, point) in size.leopardPoints.enumerated() {
            var spotContext = context
            spotContext.translateBy(x: point.x * scale, y: point.y * scale)
            spotContext.rotate(by: .degrees(Double(index * 53)))
            spotContext.fill(circle, with: .color(SwatchPalette.leopardCenter))
            spotContext.stroke(circle, with: .color(spot), style: strokeStyle)
        }
    }

    private func drawSnake(
        base: Color, scaleColor: Color, in context: inout GraphicsContext, bounds: CGRect,
        side: CGFloat
    ) {
        context.fill(Path(bounds), with: .color(base))
        let count = size.snakeCount
        let step = side / CGFloat(count)
        let half = step * 0.4
        var primary = Path()
        var secondary = Path()
        for row in 0...(count * 2) {
            let rowOffset: CGFloat = row.isMultiple(of: 2) ? 0 : 0.5
            let cy = CGFloat(row) * step / 2
            for col in 0...count {
                let cx = (CGFloat(col) + rowOffset) * step
                if (row + col).isMultiple(of: 2) {
                    addDiamond(to: &secondary, x: cx, y: cy, half: half)
                } else {
                    addDiamond(to: &primary, x: cx, y: cy, half: half)
                }
            }
        }
        context.fill(secondary, with: .color(SwatchPalette.snakeSecondaryScale))
        context.fill(primary, with: .color(scaleColor))
    }

    private func addDiamond(to path: inout Path, x: CGFloat, y: CGFloat, half: CGFloat) {
        path.move(to: CGPoint(x: x, y: y - half))
        path.addLine(to: CGPoint(x: x + half, y: y))
        path.addLine(to: CGPoint(x: x, y: y + half))
        path.addLine(to: CGPoint(x: x - half, y: y))
        path.closeSubpath()
    }
}

/// A swatch and the color's own name, as tables and records show it. A color without a name reads
/// its families.
package struct ColorLabel: View {
    private let color: ProductColorFact
    private let size: ColorSwatch.Size

    package init(_ color: ProductColorFact, size: ColorSwatch.Size = .medium) {
        self.color = color
        self.size = size
    }

    package var body: some View {
        HStack(spacing: size == .small ? CubbyTokens.Space.xs : CubbyTokens.Space.sm) {
            ColorSwatch(color, size: size)
            Text(color.displayName ?? "Not known")
        }
        .accessibilityElement(children: .combine)
    }
}

nonisolated package extension ProductColorFact {
    /// The drawing to render instead of `pattern` and `hexes`, when the server sent one.
    var resolvedDrawing: ProductColorDrawing? {
        drawing.valueIfPresent ?? nil
    }

    /// The maker's own name exactly as stored, else its families, else nil.
    var displayName: String? {
        if let name, !name.isEmpty { return name }
        return families.isEmpty ? nil : families.map(\.rawValue).joined(separator: ", ")
    }
}

#if os(iOS)
    package extension Image {
        /// A small swatch for a menu row. Menus draw images and text, never other views.
        init(menuSwatch hex: ProductSwatchHex) {
            let side = 18.0
            let format = UIGraphicsImageRendererFormat.preferred()
            let bounds = CGRect(x: 0, y: 0, width: side, height: side)
            let image = UIGraphicsImageRenderer(bounds: bounds, format: format).image { _ in
                let dot = UIBezierPath(ovalIn: bounds.insetBy(dx: 1, dy: 1))
                UIColor(Color(swatchHex: hex) ?? .clear).setFill()
                dot.fill()
                // One gray edge keeps white and black shades visible in both appearances.
                UIColor.systemGray.setStroke()
                dot.lineWidth = 1
                dot.stroke()
            }
            self.init(uiImage: image.withRenderingMode(.alwaysOriginal))
        }
    }
#endif

package extension Color {
    /// A stored `#RRGGBB` shade.
    init?(swatchHex: ProductSwatchHex) {
        guard swatchHex.count == 7, swatchHex.first == "#",
            let rgb = UInt32(swatchHex.dropFirst(), radix: 16)
        else { return nil }
        self.init(hex: rgb)  // token-ok: a product's own shade is data, not theme
    }

    /// This color as the `#RRGGBB` a shade is stored in. A picked color outside sRGB is clamped.
    func swatchHex(in environment: EnvironmentValues) -> ProductSwatchHex {
        let resolved = resolve(in: environment)
        let channels = [resolved.red, resolved.green, resolved.blue].map {
            Int((min(max($0, 0), 1) * 255).rounded())
        }
        return "#" + channels.map { String(format: "%02X", $0) }.joined()
    }
}
