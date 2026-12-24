import CubbyDesignSystem
import CubbyKitCore
import SwiftUI

/// Layer 6 — Domain specimens (`DomainMark`, `CurrentDeviceBadge`, `OrderScopePicker`, `ErrorReportSheet`).
enum KitchenSinkDomainSection {
    static let entries: [DesignSystemCatalogEntry] = [
        .rendered(
            "domainMark",
            layer: .domain,
            title: "DomainMark & entitySymbol(for:)",
            files: ["Domain/DomainMark.swift"],
            summary:
                "Dot, symbol, and chip marks across all 7 AppDomains and manifest EntityKeys in muted and hued styles."
        ) { DomainMarkSpecimen(config: $0) },
        .rendered(
            "currentDeviceBadge",
            layer: .domain,
            title: "CurrentDeviceBadge",
            files: ["Domain/CurrentDeviceBadge.swift"],
            summary: "Interaction-tinted compact pill identifying This device or This app."
        ) { CurrentDeviceBadgeSpecimen(config: $0) },
        .rendered(
            "orderScopePicker",
            layer: .domain,
            title: "OrderScopePicker",
            files: ["Domain/OrderScopePicker.swift"],
            summary: "Mine or Everyone, as a switch beside a heading or a choice inside a filter menu."
        ) { _ in OrderScopePickerSpecimen() },
        .rendered(
            "errorReportSheet",
            layer: .domain,
            title: "ErrorReportSheet & DiagnosticCopyButton",
            files: ["Domain/ErrorReportSheet.swift"],
            summary:
                "Full observability error report sheet (validation issues, causes, stack trace, HTTP failure, Sentry/CF links) and copy control."
        ) { ErrorReportSheetSpecimen(config: $0) },
        .nonVisual(
            "webHandoff",
            layer: .domain,
            title: "WebHandoff & Clipboard",
            files: ["Domain/WebHandoff.swift"],
            reason:
                "Pure web URL builder and cross-platform pasteboard helper; exercised via OpenOnWebButton and DiagnosticCopyButton."
        ),
        .nonVisual(
            "refreshControl",
            layer: .domain,
            title: "RefreshControl & SceneRefresh",
            files: ["Domain/RefreshControl.swift"],
            reason: "Cross-platform pull-to-refresh and macOS ⌘R SceneRefresh ViewModifier and coordinator."
        ),
        .nonVisual(
            "scanFeedback",
            layer: .domain,
            title: "ScanFeedback",
            files: ["Domain/ScanFeedback.swift"],
            reason:
                "Haptic sensoryFeedback and iOS AudioServices sound ViewModifier for barcode scan outcomes."
        ),
        .nonVisual(
            "draftDismissal",
            layer: .domain,
            title: "DraftDismissal",
            files: ["Domain/DraftDismissal.swift"],
            reason: "Dirty-draft dismissal guard and confirmationDialog ViewModifier for editors."
        ),
        .nonVisual(
            "imageCaches",
            layer: .domain,
            title: "ImageCaches",
            files: ["Domain/ImageCaches.swift"],
            reason: "Static Nuke memory and disk cache reset helper called on sign-out and server switch."
        ),
    ]
}

private struct OrderScopePickerSpecimen: View {
    @State private var orders = OrderScope.mine

    var body: some View {
        HStack(spacing: CubbyTokens.Space.lg) {
            OrderScopePicker(selection: $orders)
            Menu("Show") { OrderScopePicker(selection: $orders, style: .menu) }
        }
    }
}

private struct DomainMarkSpecimen: View {
    let config: KitchenSinkConfig

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            Text("All seven domains across dot, symbol, and chip styles").cubbyEyebrow()
            WellInset {
                ForEach(AppDomain.allCases) { domain in
                    HStack(spacing: CubbyTokens.Space.md) {
                        DomainMark(domain, style: .chip, size: 10)
                        DomainMark(domain, style: .dot, size: 8, hued: false)
                        DomainMark(domain, style: .dot, size: 8, hued: true)
                        DomainMark(domain, style: .symbol, size: 14, hued: false)
                        DomainMark(domain, style: .symbol, size: 14, hued: true)
                        Text(domain.title)
                            .font(.subheadline.weight(.medium))
                        Spacer()
                        Text(domain.symbol.rawValue)
                            .font(.caption2.monospaced())
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                }
            }

            Text("EntityKey marks via entitySymbol(for:)").cubbyEyebrow()
            WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
                ForEach(
                    [EntityKey.product, .recipe, .location, .purchase, .task, .plant, .expense], id: \.self
                ) {
                    key in
                    HStack(spacing: CubbyTokens.Space.xs) {
                        DomainMark(key, style: .symbol, size: 14, hued: true)
                        Text(
                            config.worstCase
                                ? "\(EntityCatalog[key].plural) (\(key.domain.title))"
                                : EntityCatalog[key].singular
                        )
                        .font(.caption.weight(.medium))
                    }
                    .padding(.horizontal, CubbyTokens.Space.sm)
                    .padding(.vertical, CubbyTokens.Space.xs)
                    .sunroomSurface(.well)
                }
            }
        }
    }
}

private struct CurrentDeviceBadgeSpecimen: View {
    let config: KitchenSinkConfig

    var body: some View {
        WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
            CurrentDeviceBadge(label: "This device")
            CurrentDeviceBadge(label: "This app")
            if config.worstCase {
                CurrentDeviceBadge(label: "This Mac Studio companion worker")
            }
        }
    }
}

private struct ErrorReportSheetSpecimen: View {
    let config: KitchenSinkConfig
    @State private var showingSheet = false
    @State private var retryTriggered = false

    private var diagnostic: ErrorDiagnostic {
        KitchenSinkFixtures.sampleDiagnostic(worstCase: config.worstCase)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            WellInset {
                Text(diagnostic.title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(CubbyTokens.destructive)
                Text(diagnostic.summary)
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.foregroundSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }

            WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
                CubbyButton(
                    "Open ErrorReportSheet", icon: .error, role: .destructive
                ) {
                    retryTriggered = false
                    showingSheet = true
                }
                DiagnosticCopyButton(title: "Copy synthetic report", text: diagnostic.copyableReport)
                    .buttonStyle(.cubbySecondary)
            }

            if retryTriggered {
                Text("Sheet Retry callback invoked.")
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.positive)
            }
        }
        .sheet(isPresented: $showingSheet) {
            ErrorReportSheet(diagnostic: diagnostic, onRetry: { retryTriggered = true })
                .nativeSheet(.errorReport)
        }
    }
}
