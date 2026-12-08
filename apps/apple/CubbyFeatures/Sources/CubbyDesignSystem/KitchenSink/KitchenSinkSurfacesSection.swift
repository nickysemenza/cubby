import CubbyKit
import Foundation
import SwiftUI

/// Layer 3 — Surfaces specimens (`TrayContainer`, `SheetCard`, `WellInset`, `DawnDuskHeader`,
/// `ScreenStyle`).
enum KitchenSinkSurfacesSection {
    static let entries: [DesignSystemCatalogEntry] = [
        .rendered(
            "trayContainer",
            layer: .surfaces,
            title: "TrayContainer & LiveCountBadge",
            files: ["Surfaces/TrayContainer.swift"],
            summary:
                "Warm 18pt concentric Tray container with optional header, domain tint, and plain or citron LiveCountBadge."
        ) { TrayContainerSpecimen(config: $0) },
        .rendered(
            "sheetCard",
            layer: .surfaces,
            title: "SheetCard, SheetCardDivider & SunroomSurface",
            files: ["Surfaces/SheetCard.swift"],
            summary:
                "Concentric Canvas → Tray → Sheet → Well surface ladder, SheetCard rows with dividers, and .sunroomSurface(_:)."
        ) { SheetCardSpecimen(config: $0) },
        .rendered(
            "wellInset",
            layer: .surfaces,
            title: "WellInset",
            files: ["Surfaces/WellInset.swift"],
            summary:
                "Recessed 9pt Well container inside sheets for quoted evidence, payloads, and grouped facts."
        ) { WellInsetSpecimen(config: $0) },
        .rendered(
            "dawnDuskHeader",
            layer: .surfaces,
            title: "DawnDuskHeader & DayPhase",
            files: ["Surfaces/DawnDuskHeader.swift"],
            summary:
                "3×3 MeshGradient Today header adapting across dawn, day, dusk, and night phases in Light and Warm Dark."
        ) { DawnDuskHeaderSpecimen(config: $0) },
        .rendered(
            "screenStyle",
            layer: .surfaces,
            title: "ScreenStyle: Tiles, Loading & Failure States",
            files: ["Surfaces/ScreenStyle.swift"],
            summary:
                "ActionTile, LoadingIndicator, InlineLoadFailure, ActionFailureNotice, DiagnosticMessage, LoadFailureView, and previewAppearance(_:)."
        ) { ScreenStyleSpecimen(config: $0) },
    ]
}

private struct TrayContainerSpecimen: View {
    let config: KitchenSinkConfig

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            TrayContainer(
                config.worstCase ? "Needs you — Household decisions awaiting confirmation" : "Needs you",
                symbol: "bolt.fill",
                tint: CubbyTokens.cta
            ) {
                SheetCard(padding: CubbyTokens.Space.sm, spacing: CubbyTokens.Space.xs) {
                    Text("Match 3 receipt lines to Pantry products")
                        .font(.subheadline.weight(.medium))
                    Text("Citron LiveCountBadge is reserved exclusively for Needs You.")
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
            } accessory: {
                LiveCountBadge(count: config.worstCase ? 128 : 4, attention: true)
            }

            TrayContainer(
                "Pantry shelves",
                symbol: AppDomain.pantry.symbol,
                tint: AppDomain.pantry.color
            ) {
                SheetCard(padding: CubbyTokens.Space.sm, spacing: CubbyTokens.Space.xs) {
                    Text("Plain LiveCountBadge uses a recessed well fill with graphite digits.")
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
            } accessory: {
                LiveCountBadge(count: config.worstCase ? 2450 : 12, attention: false)
            }
        }
    }
}

private struct SheetCardSpecimen: View {
    let config: KitchenSinkConfig

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            Text("Concentric ladder: Canvas → Tray (18pt) → Sheet (concentric) → Well (concentric)")
                .cubbyEyebrow()
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                Text("Canvas ground").font(.caption2).foregroundStyle(CubbyTokens.graphiteSecondary)
                TrayContainer("Tray step", symbol: "rectangle.3.group") {
                    SheetCard(padding: CubbyTokens.Space.sm, spacing: CubbyTokens.Space.sm) {
                        Text("Sheet step").font(.subheadline.weight(.semibold))
                        WellInset {
                            Text("Well step — recessed, no border stroke")
                                .font(.caption)
                                .foregroundStyle(CubbyTokens.foregroundSecondary)
                        }
                    }
                }
            }
            .padding(CubbyTokens.Space.sm)
            .background(CubbyTokens.canvas, in: RoundedRectangle(cornerRadius: CubbyTokens.Radius.tray))
            .overlay(
                RoundedRectangle(cornerRadius: CubbyTokens.Radius.tray)
                    .strokeBorder(CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth)
            )

            Text("Zero-padding SheetCard with SheetCardDivider").cubbyEyebrow()
            SheetCard(padding: 0, spacing: 0) {
                row(
                    "First sheet row",
                    detail: config.worstCase ? "Long secondary detail wrapping cleanly" : "Value A")
                SheetCardDivider()
                row("Second sheet row", detail: "Value B")
                SheetCardDivider(inset: 0)
                row("Full-bleed divider above", detail: "Value C")
            }
        }
    }

    private func row(_ title: String, detail: String) -> some View {
        HStack {
            Text(title).font(.subheadline)
            Spacer(minLength: CubbyTokens.Space.sm)
            Text(detail).font(.caption).foregroundStyle(CubbyTokens.graphiteSecondary)
        }
        .padding(.horizontal, CubbyTokens.Space.md)
        .padding(.vertical, CubbyTokens.Space.sm)
    }
}

private struct WellInsetSpecimen: View {
    let config: KitchenSinkConfig

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            WellInset {
                Text("Quoted source excerpt").cubbyEyebrow()
                Text(
                    config.worstCase
                        ? "“Organic Extra-Virgin Olive Oil, Cold-Pressed Single-Estate Harvest 750mL — Qty 2 @ $18.49 (Discount -$2.00)”"
                        : "“Organic Olive Oil 750 mL — Qty 2 @ $18.49”"
                )
                .font(.subheadline)
                .fixedSize(horizontal: false, vertical: true)
                Text("EML-7F2A · line 4")
                    .font(.cubbyCode)
                    .foregroundStyle(CubbyTokens.interaction)
            }
            WellInset(padding: CubbyTokens.Space.md) {
                LabeledContent("Storage") { Text("Pantry Shelf B").font(.subheadline) }
                LabeledContent("Par level") { Text("2 bottles").font(.subheadline).monospacedDigit() }
            }
        }
    }
}

private struct DawnDuskHeaderSpecimen: View {
    let config: KitchenSinkConfig
    @State private var selectedHour = 7

    private static let fixedCalendar: Calendar = {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0) ?? .current
        return calendar
    }()

    private func date(hour: Int) -> Date {
        Self.fixedCalendar.date(
            from: DateComponents(year: 2026, month: 6, day: 15, hour: hour, minute: 30)
        ) ?? .now
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            ChoiceStrip(
                "Day phase",
                selection: $selectedHour,
                options: [
                    (7, "Dawn"),
                    (13, "Day"),
                    (18, "Dusk"),
                    (22, "Night"),
                ]
            )

            DawnDuskHeader(
                title: config.worstCase ? "Thursday, September 24 — Autumn Pantry Reset" : "Today",
                subtitle: config.worstCase
                    ? "14 tasks due · 3 meals planned · 7 proposals waiting"
                    : "4 tasks · 2 meals planned",
                date: date(hour: selectedHour)
            ) {
                LiveCountBadge(count: config.worstCase ? 19 : 3, attention: true)
            }
            .environment(\.calendar, Self.fixedCalendar)

            Text("All four household phases").cubbyEyebrow()
            LazyVGrid(
                columns: [GridItem(.adaptive(minimum: 220), spacing: CubbyTokens.Space.sm)],
                spacing: CubbyTokens.Space.sm
            ) {
                ForEach(
                    [(7, "Dawn · 07:30"), (13, "Day · 13:30"), (18, "Dusk · 18:30"), (22, "Night · 22:30")],
                    id: \.0
                ) {
                    hour, label in
                    DawnDuskHeader(title: label, subtitle: "Sunroom mesh", date: date(hour: hour))
                        .environment(\.calendar, Self.fixedCalendar)
                }
            }

            if config.reduceMotion {
                Text(
                    "Reduce Motion active: DawnDuskHeader stays static and updates only on phase boundaries."
                )
                .font(.caption)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
        }
    }
}

private struct ScreenStyleSpecimen: View {
    let config: KitchenSinkConfig
    @State private var isRetrying = false
    @State private var retryCount = 0

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            Text("ActionTile in cubbyTwoColumns").cubbyEyebrow()
            LazyVGrid(columns: cubbyTwoColumns, spacing: CubbyTokens.Space.md) {
                ActionTile(
                    title: config.worstCase ? "Scan shelf barcode or handwritten code" : "Scan code",
                    symbol: "barcode.viewfinder",
                    detail: config.worstCase ? "Pantry, garage bins, and freezer shelves" : "Code & count"
                )
                ActionTile(
                    title: "Add photo",
                    symbol: "camera",
                    detail: "Receipts & stock"
                )
            }

            Text("LoadingIndicator").cubbyEyebrow()
            LoadingIndicator(
                label: config.worstCase ? "Reconciling 142 household records…" : "Loading records")

            Text("InlineLoadFailure").cubbyEyebrow()
            WellInset {
                InlineLoadFailure(
                    diagnostic: KitchenSinkFixtures.sampleDiagnostic(worstCase: config.worstCase),
                    isRetrying: isRetrying
                ) {
                    isRetrying.toggle()
                    retryCount += 1
                }
            }

            Text("ActionFailureNotice").cubbyEyebrow()
            WellInset {
                ActionFailureNotice(
                    title: "Couldn't save changes",
                    diagnostic: KitchenSinkFixtures.sampleDiagnostic(worstCase: config.worstCase),
                    canRetry: true
                ) {
                    retryCount += 1
                }
            }

            Text("LoadFailureView (bounded)").cubbyEyebrow()
            LoadFailureView(
                title: "Couldn't load shelf",
                diagnostic: KitchenSinkFixtures.sampleDiagnostic(worstCase: config.worstCase)
            ) {
                retryCount += 1
            }
            .frame(maxWidth: .infinity, minHeight: 180)
            .sunroomSurface(.well)

            Text("DiagnosticMessage standalone (tapping Details opens ErrorReportSheet)").cubbyEyebrow()
            WellInset {
                DiagnosticMessage(
                    diagnostic: KitchenSinkFixtures.sampleDiagnostic(worstCase: config.worstCase))
            }

            if retryCount > 0 {
                Text("Retry actions triggered: \(retryCount)")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
        }
    }
}
