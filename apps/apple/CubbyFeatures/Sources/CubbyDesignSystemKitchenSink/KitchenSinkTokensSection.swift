import CubbyDesignSystem
import CubbyKitCore
import SwiftUI

/// Layer 1 — Tokens (`CubbyTokens.swift`): colours, domains, spacing, radii, and Dynamic Type.
/// All colour groups, spacing steps, and radii flow from generated `CubbyMetrics` (tokens.json).
enum KitchenSinkTokensSection {
    static let entries: [DesignSystemCatalogEntry] = [
        .rendered(
            "tokensOverview",
            layer: .tokens,
            title: "CubbyTokens: Colour Grammar, Geometry & Type",
            files: ["Tokens/CubbyTokens.swift"],
            summary:
                "Generated colour groups (including input, menu-focus and proposal edges), 7 AppDomains, spacing rhythm, the flat paper-and-hairline radius ladder, and Dynamic Type styles from packages/design-tokens/tokens.json."
        ) { KitchenSinkTokensSpecimen(config: $0) },
        .rendered(
            "cubbyOrchardStyle",
            layer: .tokens,
            title: "CubbyOrchardStyle: Fixed-Scheme Palette & Density",
            files: ["Tokens/CubbyOrchardStyle.swift"],
            summary:
                "The Orchard surface, ink and accent roles resolved for one colour scheme (Light and Warm Dark side by side, whatever the app appearance), with the shared control and row heights."
        ) { _ in KitchenSinkOrchardStyleSpecimen() },
        .nonVisual(
            "cubbyMetrics",
            layer: .tokens,
            title: "CubbyMetrics",
            files: ["Tokens/CubbyMetrics.swift"],
            reason:
                "Generated numeric constants, colour role catalog, and asset lookup maps from packages/design-tokens/tokens.json; visually surfaced via CubbyTokens."
        ),
    ]
}

/// Both fixed schemes at once: each column paints its own ground, so the pair reads the same in
/// Light, Warm Dark or side-by-side.
private struct KitchenSinkOrchardStyleSpecimen: View {
    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            HStack(alignment: .top, spacing: CubbyOrchardStyle.cardGap) {
                column("Light", style: CubbyOrchardStyle(colorScheme: .light))
                column("Warm Dark", style: CubbyOrchardStyle(colorScheme: .dark))
            }
            Text(
                "controlHeight \(Int(CubbyTokens.controlHeight)) pt · rowHeight \(Int(CubbyTokens.rowHeight)) pt · cardGap \(Int(CubbyOrchardStyle.cardGap)) pt"
            )
            .font(.caption.monospacedDigit())
            .foregroundStyle(CubbyTokens.graphiteSecondary)
        }
    }

    private func column(_ title: String, style: CubbyOrchardStyle) -> some View {
        let roles: [(String, Color)] = [
            ("canvas", style.canvas), ("tray", style.tray), ("sheet", style.sheet),
            ("well", style.well), ("hairline", style.hairline), ("inputBorder", style.inputBorder),
            ("ink", style.ink), ("secondaryInk", style.secondaryInk), ("accent", style.accent),
        ]
        return VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Text(title)
                .font(.cubbyLabel)
                .foregroundStyle(style.ink)
            ForEach(roles, id: \.0) { name, fill in
                HStack(spacing: CubbyTokens.Space.sm) {
                    RoundedRectangle(cornerRadius: CubbyTokens.Radius.chip, style: .continuous)
                        .fill(fill)
                        .frame(width: 28, height: 18)
                        .overlay(
                            RoundedRectangle(cornerRadius: CubbyTokens.Radius.chip, style: .continuous)
                                .strokeBorder(style.hairline, lineWidth: CubbyTokens.hairlineWidth)
                        )
                    Text(name)
                        .font(.caption2.monospaced())
                        .foregroundStyle(style.secondaryInk)
                        .lineLimit(1)
                }
            }
            Text("Add task")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(style.onAccent)
                .padding(.horizontal, CubbyTokens.Space.md)
                .frame(minHeight: style.controlHeight)
                .background(
                    style.accent,
                    in: RoundedRectangle(cornerRadius: CubbyTokens.Radius.control, style: .continuous)
                )
                .accessibilityHidden(true)
        }
        .padding(CubbyTokens.Space.sm)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            style.canvas, in: RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet, style: .continuous)
                .strokeBorder(style.hairline, lineWidth: CubbyTokens.hairlineWidth)
        )
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(title) Orchard palette")
    }
}

private struct KitchenSinkTokensSpecimen: View {
    let config: KitchenSinkConfig

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.lg) {
            ForEach(CubbyMetrics.colorGroups) { group in
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Text(group.label).cubbyEyebrow()
                    Text(group.rule)
                        .font(.caption2)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                    LazyVGrid(
                        columns: [GridItem(.adaptive(minimum: 140), spacing: CubbyTokens.Space.xs)],
                        alignment: .leading,
                        spacing: CubbyTokens.Space.xs
                    ) {
                        ForEach(group.roles) { role in
                            swatch(role.id, fill: Color(role.assetName))
                        }
                    }
                }
            }

            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text("Domains (AppDomain symbols & surfaces)").cubbyEyebrow()
                WrappingFactsLayout(spacing: CubbyTokens.Space.xs) {
                    ForEach(AppDomain.allCases) { domain in
                        HStack(spacing: CubbyTokens.Space.xs) {
                            Image(domain.symbol)
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(domain.color)
                            Text(domain.title)
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(CubbyTokens.foreground)
                        }
                        .padding(.horizontal, CubbyTokens.Space.sm)
                        .padding(.vertical, CubbyTokens.Space.xs)
                        .background(
                            domain.surface,
                            in: RoundedRectangle(cornerRadius: CubbyTokens.Radius.chip, style: .continuous)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: CubbyTokens.Radius.chip, style: .continuous)
                                .strokeBorder(
                                    domain.color.opacity(0.35), lineWidth: CubbyTokens.hairlineWidth)
                        )
                    }
                }
            }

            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text("Spacing rhythm (CubbyTokens.Space)").cubbyEyebrow()
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    ForEach(CubbyMetrics.spaceSteps) { step in
                        HStack(spacing: CubbyTokens.Space.sm) {
                            Text(step.id)
                                .font(.cubbyCode)
                                .frame(width: 32, alignment: .leading)
                            RoundedRectangle(cornerRadius: 3, style: .continuous)
                                .fill(CubbyTokens.cta)
                                .frame(width: step.value * 4, height: 10)
                            Text("\(Int(step.value)) pt")
                                .font(.caption.monospacedDigit())
                                .foregroundStyle(CubbyTokens.graphiteSecondary)
                        }
                    }
                }
            }

            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text("Radius ladder (CubbyTokens.Radius)").cubbyEyebrow()
                WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
                    ForEach(CubbyMetrics.radiusSteps.filter { $0.id != "pill" }) { step in
                        VStack(spacing: 2) {
                            Text(step.id).font(.caption.weight(.semibold))
                            Text("\(Int(step.value)) pt").font(.caption2.monospacedDigit())
                                .foregroundStyle(CubbyTokens.graphiteSecondary)
                        }
                        .padding(.horizontal, CubbyTokens.Space.md)
                        .padding(.vertical, CubbyTokens.Space.sm)
                        .background(
                            CubbyTokens.well,
                            in: RoundedRectangle(cornerRadius: step.value, style: .continuous)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: step.value, style: .continuous)
                                .strokeBorder(
                                    CubbyTokens.hairlineStrong, lineWidth: CubbyTokens.hairlineWidth)
                        )
                    }
                }
            }

            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text("Type scale (Font.cubby*)").cubbyEyebrow()
                let sample = config.pick(
                    "Olive Oil · Pantry",
                    "Extra-Virgin First-Cold-Press Olive Oil — Pantry Shelf B-14 ($18.50)"
                )
                let rows: [(String, Font, String)] = [
                    ("cubbyDisplay", .cubbyDisplay, config.pick("Today", sample)),
                    ("cubbyHeadline", .cubbyHeadline, sample),
                    ("cubbyTitle", .cubbyTitle, sample),
                    ("cubbyBody", .cubbyBody, sample),
                    ("cubbyData", .cubbyData, config.pick("$18.50 · 750 mL", "$14,829.75 · 99,420 g")),
                    ("cubbyFigure", .cubbyFigure, config.pick("42", "12,480")),
                    ("cubbyLabel", .cubbyLabel, sample),
                    ("cubbyCode", .cubbyCode, "PRD-4K7M · LOC-A3F2 · RUN-9X2Q"),
                ]
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    ForEach(rows, id: \.0) { name, font, text in
                        VStack(alignment: .leading, spacing: 1) {
                            Text(name)
                                .font(.caption2.monospaced())
                                .foregroundStyle(CubbyTokens.graphiteSecondary)
                            Text(text)
                                .font(font)
                                .foregroundStyle(CubbyTokens.foreground)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
            }
        }
    }

    private func swatch(_ name: String, fill: Color) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            RoundedRectangle(cornerRadius: CubbyTokens.Radius.chip, style: .continuous)
                .fill(fill)
                .frame(height: 28)
                .overlay(
                    RoundedRectangle(cornerRadius: CubbyTokens.Radius.chip, style: .continuous)
                        .strokeBorder(CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth)
                )
            Text(name)
                .font(.caption2.monospaced())
                .foregroundStyle(CubbyTokens.foregroundSecondary)
                .lineLimit(2)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}
