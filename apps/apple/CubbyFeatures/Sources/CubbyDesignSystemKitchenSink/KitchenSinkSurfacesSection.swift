import CubbyDesignSystem
import CubbyKitCore
import Foundation
import SwiftUI

/// Layer 3 — Surfaces specimens (`TrayContainer`, `SheetCard`, `WellInset`, `ScreenStyle`).
enum KitchenSinkSurfacesSection {
    static let entries: [DesignSystemCatalogEntry] = [
        .rendered(
            "trayContainer",
            layer: .surfaces,
            title: "TrayContainer & LiveCountBadge",
            files: ["Surfaces/TrayContainer.swift"],
            summary:
                "Warm 12pt Tray for sidebar, inspector and edge panels with optional header, domain tint, and plain or citron LiveCountBadge."
        ) { TrayContainerSpecimen(config: $0) },
        .rendered(
            "sheetCard",
            layer: .surfaces,
            title: "SheetCard & SunroomSurface",
            files: ["Surfaces/SheetCard.swift"],
            summary:
                "Flat paper-and-hairline sheets: titled groups of 12pt SheetCards on the canvas, rows parted by separators, and .sunroomSurface(_:)."
        ) { SheetCardSpecimen(config: $0) },
        .rendered(
            "wellInset",
            layer: .surfaces,
            title: "WellInset",
            files: ["Surfaces/WellInset.swift"],
            summary:
                "Recessed 8pt Well fill (no stroke) inside sheets for quoted evidence, payloads, and grouped facts."
        ) { WellInsetSpecimen(config: $0) },
        .rendered(
            "noticeSurface",
            layer: .surfaces,
            title: "Notice surface",
            files: ["Surfaces/NoticeSurface.swift"],
            summary:
                "The tinted card behind a page notice or a delivered box, in a condition's fill and ink."
        ) { NoticeSurfaceSpecimen(config: $0) },
        .rendered(
            "cubbyEmptyState",
            layer: .surfaces,
            title: "EmptyState",
            files: ["Surfaces/EmptyState.swift"],
            summary:
                "Shared empty state: one quiet muted line inline, or a ContentUnavailableView wrapper for full pages."
        ) { CubbyEmptyStateSpecimen(config: $0) },
        .rendered(
            "screenStyle",
            layer: .surfaces,
            title: "ScreenStyle: Loading & Failure States",
            files: ["Surfaces/ScreenStyle.swift"],
            summary:
                "LoadingIndicator, InlineLoadFailure, ActionFailureNotice, DiagnosticMessage, LoadFailureView, and previewAppearance(_:)."
        ) { ScreenStyleSpecimen(config: $0) },
    ]
}

private struct TrayContainerSpecimen: View {
    let config: KitchenSinkConfig

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            TrayContainer(
                config.worstCase ? "Needs you — Household decisions awaiting confirmation" : "Needs you",
                symbol: .automation,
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
            Text("Flat paper and hairline: Canvas → Sheet (12pt) → Well (8pt)")
                .cubbyEyebrow()
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                Text("Titled group on the canvas")
                    .font(.cubbyTitle)
                    .foregroundStyle(CubbyTokens.foreground)
                    .padding(.horizontal, CubbyTokens.Space.xs)
                SheetCard(padding: CubbyTokens.Space.sm, spacing: CubbyTokens.Space.sm) {
                    Text("Sheet step").font(.subheadline.weight(.semibold))
                    WellInset {
                        Text("Well step — recessed, no border stroke")
                            .font(.caption)
                            .foregroundStyle(CubbyTokens.foregroundSecondary)
                    }
                }
            }
            .padding(CubbyTokens.Space.sm)
            .background(
                CubbyTokens.canvas,
                in: RoundedRectangle(cornerRadius: CubbyTokens.Radius.tray, style: .continuous)
            )
            .overlay(
                RoundedRectangle(cornerRadius: CubbyTokens.Radius.tray, style: .continuous)
                    .strokeBorder(CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth)
            )

            Text("Zero-padding SheetCard with Separator").cubbyEyebrow()
            SheetCard(padding: 0, spacing: 0) {
                row(
                    "First sheet row",
                    detail: config.worstCase ? "Long secondary detail wrapping cleanly" : "Value A")
                Separator(inset: CubbyTokens.Space.md)
                row("Second sheet row", detail: "Value B")
                Separator()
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

private struct NoticeSurfaceSpecimen: View {
    let config: KitchenSinkConfig

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            Label(SharedCopy.Receiving.deliveredNotPutAway, icon: .warning)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(CubbyTokens.warningInk)
            Text(
                config.worstCase
                    ? "Extra long cotton percale sheet set with matching pillowcases" : "Linen sheets"
            )
            .font(.subheadline)
            .fixedSize(horizontal: false, vertical: true)
        }
        .noticeSurface(ink: CubbyTokens.warningInk, fill: CubbyTokens.warningSurface)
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

private struct CubbyEmptyStateSpecimen: View {
    let config: KitchenSinkConfig

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            Text("Inline empty state").cubbyEyebrow()
            WellInset {
                EmptyState(
                    config.pick("Nothing recorded.", "No matching items recorded for this period."),
                    style: .inline
                )
            }
            Text("Page empty state").cubbyEyebrow()
            EmptyState(
                config.pick("No records yet", "No pantry records match these filters"),
                icon: .product,
                description: "Add an item or clear the active filter to browse everything.",
                style: .page
            ) {
                CubbyButton("Clear filters", role: .secondary) {}
            }
            .frame(maxWidth: .infinity, minHeight: 180)
            .sunroomSurface(.well)
        }
    }
}

private struct ScreenStyleSpecimen: View {
    let config: KitchenSinkConfig
    @State private var isRetrying = false
    @State private var retryCount = 0

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            Text("LoadingIndicator").cubbyEyebrow()
            LoadingIndicator()
            LoadingIndicator(
                label: config.worstCase ? "Reconciling 142 household records…" : "Loading records…")

            Text("InlineLoadFailure").cubbyEyebrow()
            WellInset {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                    InlineLoadFailure(
                        title: "shelves",
                        diagnostic: KitchenSinkFixtures.sampleDiagnostic(worstCase: config.worstCase),
                        isRetrying: isRetrying
                    ) {
                        isRetrying = true
                        defer { isRetrying = false }
                        try? await Task.sleep(for: .milliseconds(350))
                        retryCount += 1
                    }
                    Divider()
                    InlineLoadFailure(
                        diagnostic: KitchenSinkFixtures.sampleDiagnostic(worstCase: config.worstCase),
                        isRetrying: isRetrying
                    ) {
                        isRetrying = true
                        defer { isRetrying = false }
                        try? await Task.sleep(for: .milliseconds(350))
                        retryCount += 1
                    }
                }
            }

            Text("ActionFailureNotice").cubbyEyebrow()
            WellInset {
                ActionFailureNotice(
                    title: "Couldn’t save changes",
                    diagnostic: KitchenSinkFixtures.sampleDiagnostic(worstCase: config.worstCase),
                    canRetry: true
                ) {
                    retryCount += 1
                }
            }

            Text("LoadFailureView (bounded)").cubbyEyebrow()
            LoadFailureView(
                title: "shelf",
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
