import CoreGraphics
import CubbyDesignSystem
import CubbyKitCore
import Foundation
import SwiftUI

/// Appearance mode for the Kitchen Sink sandbox.
package enum KitchenSinkAppearance: String, CaseIterable, Identifiable {
    case app
    case light
    case warmDark
    case sideBySide

    package var id: Self { self }

    package var title: String {
        switch self {
        case .app: "App"
        case .light: "Light"
        case .warmDark: "Warm Dark"
        case .sideBySide: "Side-by-side"
        }
    }

    package var scheme: ColorScheme? {
        switch self {
        case .app, .sideBySide: nil
        case .light: .light
        case .warmDark: .dark
        }
    }
}

/// Dynamic Type preview override for the Kitchen Sink sandbox.
package enum KitchenSinkTextSize: String, CaseIterable, Identifiable {
    case app
    case defaultSize
    case large
    case ax2

    package var id: Self { self }

    package var title: String {
        switch self {
        case .app: "App"
        case .defaultSize: "Default"
        case .large: "Large"
        case .ax2: "AX2"
        }
    }

    package var dynamicTypeSize: DynamicTypeSize? {
        switch self {
        case .app: nil
        case .defaultSize: .large
        case .large: .xxLarge
        case .ax2: .accessibility2
        }
    }
}

/// Shared simulation flags threaded into every specimen section.
nonisolated package struct KitchenSinkConfig: Hashable, Sendable {
    package var worstCase = false
    package var reduceMotion = false

    package init(worstCase: Bool = false, reduceMotion: Bool = false) {
        self.worstCase = worstCase
        self.reduceMotion = reduceMotion
    }

    package func pick<T>(_ normal: T, _ stress: T) -> T {
        worstCase ? stress : normal
    }
}

/// Applies an optional `DynamicTypeSize` override without branching view identity.
private struct PreviewDynamicTypeModifier: ViewModifier {
    let size: DynamicTypeSize?
    @Environment(\.dynamicTypeSize) private var envSize

    func body(content: Content) -> some View {
        content.dynamicTypeSize(size ?? envSize)
    }
}

extension View {
    func previewDynamicType(_ size: DynamicTypeSize?) -> some View {
        modifier(PreviewDynamicTypeModifier(size: size))
    }
}

/// Section banner above each design-system layer in the continuous vertical catalog.
struct KitchenSinkLayerHeader: View {
    let title: String
    let symbol: String
    let count: Int
    var subtitle: String? = nil

    @Environment(\.kitchenSinkStyle) private var style

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            HStack(spacing: CubbyTokens.Space.sm) {
                Image(systemName: symbol)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(style.accent)
                    .accessibilityHidden(true)
                Text(title)
                    .font(.cubbyHeadline)
                    .foregroundStyle(style.ink)
                    .accessibilityAddTraits(.isHeader)
                Spacer(minLength: CubbyTokens.Space.sm)
                NativeCountBadge(count: count)
            }
            if let subtitle {
                Text(subtitle)
                    .font(.caption)
                    .foregroundStyle(style.secondaryInk)
            }
        }
        .padding(.top, CubbyTokens.Space.sm)
    }
}

/// Uniform card framing every specimen with its title, relative source file path(s), and summary.
package struct KitchenSinkSpecimenCard<Content: View>: View {
    let entry: DesignSystemCatalogEntry
    private let content: Content
    @Environment(\.kitchenSinkStyle) private var style

    package init(entry: DesignSystemCatalogEntry, @ViewBuilder content: () -> Content) {
        self.entry = entry
        self.content = content()
    }

    package var body: some View {
        VStack(alignment: .leading, spacing: KitchenSinkStyle.cardGap) {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                    Text(entry.title)
                        .font(.cubbyTitle)
                        .foregroundStyle(style.ink)
                    Spacer(minLength: CubbyTokens.Space.xs)
                    Text(entry.categoryTitle)
                        .cubbyEyebrow()
                }
                Text(entry.files.joined(separator: ", "))
                    .font(.cubbyCode)
                    .foregroundStyle(style.accent)
                    .textSelection(.enabled)
                Text(entry.summary)
                    .font(.caption)
                    .foregroundStyle(style.secondaryInk)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Rectangle()
                .fill(style.hairline)
                .frame(height: CubbyTokens.hairlineWidth)
                .accessibilityHidden(true)
            content
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(CubbyTokens.Space.md)
        .kitchenSinkSheet(style)
    }
}

/// Pure synthetic fixtures for offline, deterministic rendering across every Kitchen Sink specimen.
/// Never contains real household records or identifiers.
package enum KitchenSinkFixtures {
    /// Deterministic local `CGImage` swatches so `Thumb`, `CameraCaptureTrayView`, and
    /// `StackedPhotoReviewDeckView` render crisp offline previews without network fetches.
    static func syntheticImage(
        top: (r: CGFloat, g: CGFloat, b: CGFloat),
        bottom: (r: CGFloat, g: CGFloat, b: CGFloat),
        accent: (r: CGFloat, g: CGFloat, b: CGFloat),
        size: CGSize = CGSize(width: 240, height: 180)
    ) -> CGImage {
        let width = max(1, Int(size.width))
        let height = max(1, Int(size.height))
        let space = CGColorSpaceCreateDeviceRGB()
        let bitmapInfo = CGImageAlphaInfo.premultipliedLast.rawValue
        guard
            let context = CGContext(
                data: nil,
                width: width,
                height: height,
                bitsPerComponent: 8,
                bytesPerRow: width * 4,
                space: space,
                bitmapInfo: bitmapInfo
            )
        else {
            fatalError("Failed to allocate CGContext for synthetic Kitchen Sink preview.")
        }

        let gradientColors = [
            CGColor(colorSpace: space, components: [top.r, top.g, top.b, 1])!,
            CGColor(colorSpace: space, components: [bottom.r, bottom.g, bottom.b, 1])!,
        ]
        if let gradient = CGGradient(
            colorsSpace: space, colors: gradientColors as CFArray, locations: [0, 1]
        ) {
            context.drawLinearGradient(
                gradient,
                start: CGPoint(x: 0, y: CGFloat(height)),
                end: CGPoint(x: CGFloat(width), y: 0),
                options: []
            )
        }

        // Botanical circle accent in the top-right quadrant.
        context.setFillColor(red: accent.r, green: accent.g, blue: accent.b, alpha: 0.45)
        let circleDiameter = min(CGFloat(width), CGFloat(height)) * 0.56
        context.fillEllipse(
            in: CGRect(
                x: CGFloat(width) * 0.48,
                y: CGFloat(height) * 0.34,
                width: circleDiameter,
                height: circleDiameter
            )
        )

        // Quiet ground band along the lower edge.
        context.setFillColor(red: 1, green: 1, blue: 1, alpha: 0.22)
        context.fill(CGRect(x: 0, y: 0, width: CGFloat(width), height: CGFloat(height) * 0.22))

        return context.makeImage()!
    }

    static let samplePhotoOlive: CGImage = syntheticImage(
        top: (0.86, 0.89, 0.77), bottom: (0.47, 0.58, 0.36), accent: (0.29, 0.42, 0.24)
    )
    static let samplePhotoTerracotta: CGImage = syntheticImage(
        top: (0.94, 0.82, 0.74), bottom: (0.76, 0.41, 0.29), accent: (0.95, 0.88, 0.76)
    )
    static let samplePhotoPlum: CGImage = syntheticImage(
        top: (0.87, 0.81, 0.90), bottom: (0.47, 0.34, 0.54), accent: (0.93, 0.86, 0.95)
    )
    static let samplePhotoTeal: CGImage = syntheticImage(
        top: (0.79, 0.89, 0.88), bottom: (0.21, 0.49, 0.47), accent: (0.88, 0.94, 0.93)
    )

    static let logoMarkImage: CGImage = {
        let size = 128
        let space = CGColorSpaceCreateDeviceRGB()
        let context = CGContext(
            data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: size * 4,
            space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        )!
        context.clear(CGRect(x: 0, y: 0, width: size, height: size))
        // Dark wordmark-like emblem on transparent background to demonstrate `logoPlate` in Warm Dark.
        context.setFillColor(red: 0.11, green: 0.11, blue: 0.12, alpha: 1)
        context.fillEllipse(in: CGRect(x: 18, y: 18, width: 92, height: 92))
        context.setFillColor(red: 0.96, green: 0.95, blue: 0.92, alpha: 1)
        context.fill(CGRect(x: 42, y: 42, width: 44, height: 44))
        context.setFillColor(red: 0.11, green: 0.11, blue: 0.12, alpha: 1)
        context.fillEllipse(in: CGRect(x: 52, y: 52, width: 24, height: 24))
        return context.makeImage()!
    }()

    /// Decodes a synthetic `EnumOptionIcon` from JSON (its generated struct keeps internal memberwise init).
    static func optionIcon(sfSymbol: String) -> EnumOptionIcon? {
        let json = #"{"phosphor":"sparkle","sfSymbol":"\#(sfSymbol)"}"#
        return try? JSONDecoder().decode(EnumOptionIcon.self, from: Data(json.utf8))
    }

    static func sampleOptionExplanation(worstCase: Bool) -> OptionExplanation {
        let targets =
            worstCase
            ? "Unmatched pantry receipts, multi-line wholesale invoices, and partially reconciled shelf stock snapshots across all storage zones."
            : "Unmatched receipts and shelf stock photos."
        let exclusions =
            worstCase
            ? "Archived fiscal years, manually locked ledger transfers, and items with explicit negative-knowledge exceptions."
            : "Already-confirmed ledger lines."
        let effects =
            worstCase
            ? "Proposes normalized product links, updates running inventory projections, and queues human review when confidence falls below threshold."
            : "Creates draft suggestions for member review."
        let dependencies =
            worstCase
            ? "Requires active household catalog, readable receipt attachment, and reachable inference quota."
            : "Active catalog and readable photo."
        let cost =
            worstCase
            ? "Draws from household AI budget (approx. 1,450 input tokens and 380 output tokens per page)."
            : "Included in household budget."
        let recovery =
            worstCase
            ? "Safe to retry at any time; dismissing a proposal leaves underlying records untouched and clears the quiet proposal border."
            : "Dismiss or retry without data loss."
        let payload: [String: String] = [
            "targets": targets,
            "exclusions": exclusions,
            "effects": effects,
            "dependencies": dependencies,
            "cost": cost,
            "recovery": recovery,
        ]
        let data = try! JSONEncoder().encode(payload)
        return try! JSONDecoder().decode(OptionExplanation.self, from: data)
    }

    package static func sampleDiagnostic(
        worstCase: Bool = false,
        context: String = "kitchenSink.preview"
    ) -> ErrorDiagnostic {
        let message =
            worstCase
            ? "The synthetic sample record could not be saved because two required provenance fields failed validation and the upstream metadata fetch timed out after 14,280 ms."
            : "The sample record could not be saved."
        let fieldMessage =
            worstCase
            ? "Enter a concise product title without leading control characters or duplicate vendor qualifiers."
            : "Enter a title."
        let raw = #"""
            {
              "code": "VALIDATION_FAILED",
              "message": "\#(message)",
              "requestId": "req-synth-01928374",
              "reason": "invalid_input",
              "validationIssues": [
                {"path":["fields","title"],"code":"required","message":"\#(fieldMessage)"},
                {"path":["fields","unit"],"code":"invalid_enum","message":"Choose a supported household unit."}
              ],
              "diagnostics": {
                "origin":"server",
                "operation":"entity.mutate",
                "entity":"product",
                "module":"kitchen-sink",
                "stage":"validate",
                "sentryEventId":"0123456789abcdef0123456789abcdef",
                "cfRayId":"0000000000000001-SJC",
                "causes":[
                  {
                    "name":"ValidationError",
                    "message":"Missing title on synthetic preview draft.",
                    "code":"ERR_VALIDATION",
                    "status":422,
                    "stack":"validateTitle() -> KernelMutation.swift:42\nsavePreviewRecord() -> KitchenSinkFixtures.swift:120"
                  }
                ],
                "http":{
                  "url":"https://example.invalid/preview/entity-mutate",
                  "status":422,
                  "statusText":"Unprocessable Content",
                  "contentType":"application/json",
                  "elapsedMs":142,
                  "body":"{\"error\":\"synthetic validation preview\"}"
                }
              }
            }
            """#
        let error = CubbyAPIError.decode(status: 400, operationID: "entity.mutate", body: Data(raw.utf8))
        return ErrorDiagnostic(error: error, context: context)
    }
}
