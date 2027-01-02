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
            title: "CubbyTokens: Colour Grammar, Geometry, Type & Lists",
            files: ["Tokens/CubbyTokens.swift"],
            summary:
                "Generated colour groups (including input, menu-focus and proposal edges), 7 AppDomains, spacing rhythm, the flat paper-and-hairline radius ladder, native list density, and Dynamic Type styles from packages/design-tokens/tokens.json."
        ) { KitchenSinkTokensSpecimen(config: $0) },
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

            KitchenSinkListDensitySpecimen(config: config)

            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text("Type scale (Font.cubby*)").cubbyEyebrow()
                let sample = config.pick(
                    "Olive Oil · Pantry",
                    "Extra-Virgin First-Cold-Press Olive Oil — Pantry Shelf B-14 ($18.50)"
                )
                let rows: [(String, Font, String)] = [
                    ("cubbyDisplay", .cubbyDisplay, config.pick("Today", sample)),
                    ("cubbyEditorialDisplay", .cubbyEditorialDisplay, config.pick("Roast Chicken", sample)),
                    ("cubbyEditorialHeadline", .cubbyEditorialHeadline, config.pick("Nutrition", sample)),
                    (
                        "cubbyEditorialBody", .cubbyEditorialBody,
                        config.pick(
                            "Rest ten minutes before carving so the juices settle.",
                            "Rest ten minutes on a warm board before carving so the juices settle cleanly across the grain."
                        )
                    ),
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

private struct KitchenSinkListDensitySpecimen: View {
    let config: KitchenSinkConfig
    @ScaledMetric(relativeTo: .body) private var baseHeight: CGFloat = 110
    @ScaledMetric(relativeTo: .body) private var expandedHeight: CGFloat = 145

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            Text("Native list spacing").cubbyEyebrow()
            List {
                Section("Section insets") {
                    Text("Sand the potting bench")
                    Text("Oil the bench")
                }
            }
            .listStyle(.inset)
            .cubbySectionStyle()
            .frame(height: baseHeight)

            List {
                Section("Compact detail") {
                    LabeledContent("Location") {
                        Text(config.pick("Workshop", "Covered work area beside the potting shed"))
                    }
                    LabeledContent("Time", value: "45 min")
                }
            }
            .listStyle(.inset)
            .cubbyDetailDensity()
            .frame(height: config.pick(baseHeight, expandedHeight))
        }
    }
}
