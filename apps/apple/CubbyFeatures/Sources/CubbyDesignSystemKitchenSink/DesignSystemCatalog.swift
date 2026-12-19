import CubbyDesignSystem
import CubbyKitCore
import Foundation
import SwiftUI

/// Six design system layers plus app and extension content supplied by the host.
nonisolated package enum DesignSystemLayer: String, CaseIterable, Identifiable, Sendable, Hashable {
    case tokens
    case primitives
    case surfaces
    case dataInk
    case machinery
    case domain
    case entityChrome
    case widgets

    package var id: Self { self }

    package var title: String {
        switch self {
        case .tokens: "Tokens"
        case .primitives: "Primitives"
        case .surfaces: "Surfaces"
        case .dataInk: "DataInk"
        case .machinery: "Machinery"
        case .domain: "Domain"
        case .entityChrome: "Entity Chrome"
        case .widgets: "Widgets"
        }
    }

    package var symbol: CubbyIcon {
        switch self {
        case .tokens: .appearance
        case .primitives: .shapes
        case .surfaces: .layout
        case .dataInk: .breakdown
        case .machinery: .settings
        case .domain: .house
        case .entityChrome: .link
        case .widgets: .layout
        }
    }
}

/// Top-level filter tabs in the Kitchen Sink sandbox bar, also addressable via `cubby://ui?layer=<name>`.
nonisolated package enum KitchenSinkFilter: String, CaseIterable, Identifiable, Sendable, Hashable {
    case all
    case tokens
    case primitives
    case surfaces
    case dataInk
    case machinery
    case domain
    case entityChrome
    case widgets
    case audit

    package var id: Self { self }

    package var title: String {
        switch self {
        case .all: "All"
        case .tokens: "Tokens"
        case .primitives: "Primitives"
        case .surfaces: "Surfaces"
        case .dataInk: "DataInk"
        case .machinery: "Machinery"
        case .domain: "Domain"
        case .entityChrome: "Entity Chrome"
        case .widgets: "Widgets"
        case .audit: "Audit"
        }
    }

    package var layer: DesignSystemLayer? {
        switch self {
        case .tokens: .tokens
        case .primitives: .primitives
        case .surfaces: .surfaces
        case .dataInk: .dataInk
        case .machinery: .machinery
        case .domain: .domain
        case .entityChrome: .entityChrome
        case .widgets: .widgets
        case .all, .audit: nil
        }
    }

    package static func from(queryValue: String?) -> Self {
        guard let raw = queryValue?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return .all
        }
        let normalized = raw.lowercased()
            .replacingOccurrences(of: "-", with: "")
            .replacingOccurrences(of: "_", with: "")
            .replacingOccurrences(of: " ", with: "")
        switch normalized {
        case "all": return .all
        case "tokens", "token": return .tokens
        case "primitives", "primitive": return .primitives
        case "surfaces", "surface": return .surfaces
        case "dataink": return .dataInk
        case "machinery": return .machinery
        case "domain": return .domain
        case "entitychrome", "chrome", "entity": return .entityChrome
        case "widgets", "widget", "activities": return .widgets
        case "audit", "completeness": return .audit
        default: return .all
        }
    }
}

/// One typed catalog manifest record. Each non-`KitchenSink` `.swift` file under
/// `Sources/CubbyDesignSystem/` appears exactly once across `DesignSystemCatalog.entries`, either
/// with a live `render` closure or an explicit `nonVisualReason`.
package struct DesignSystemCatalogEntry: Identifiable, Sendable {
    package let id: String
    package let layer: DesignSystemLayer
    package let title: String
    package let summary: String
    package let files: [String]
    package let nonVisualReason: String?
    private let renderClosure: (@MainActor @Sendable (KitchenSinkConfig) -> AnyView)?

    nonisolated package var categoryTitle: String { layer.title }

    package var isRendered: Bool { renderClosure != nil }

    package var statusLabel: String { isRendered ? "rendered" : "internal-support" }

    package func makeBody(_ config: KitchenSinkConfig) -> AnyView {
        renderClosure?(config) ?? AnyView(EmptyView())
    }

    nonisolated package static func rendered<V: View>(
        _ id: String,
        layer: DesignSystemLayer,
        title: String,
        files: [String],
        summary: String,
        @ViewBuilder content: @escaping @MainActor @Sendable (KitchenSinkConfig) -> V
    ) -> Self {
        Self(
            id: id,
            layer: layer,
            title: title,
            summary: summary,
            files: files,
            nonVisualReason: nil,
            renderClosure: { AnyView(content($0)) }
        )
    }

    nonisolated package static func nonVisual(
        _ id: String,
        layer: DesignSystemLayer,
        title: String,
        files: [String],
        reason: String
    ) -> Self {
        Self(
            id: "support.\(id)",
            layer: layer,
            title: title,
            summary: reason,
            files: files,
            nonVisualReason: reason,
            renderClosure: nil
        )
    }

    nonisolated package func matches(query: String) -> Bool {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !needle.isEmpty else { return true }
        return title.localizedCaseInsensitiveContains(needle)
            || summary.localizedCaseInsensitiveContains(needle)
            || categoryTitle.localizedCaseInsensitiveContains(needle)
            || files.contains { $0.localizedCaseInsensitiveContains(needle) }
    }
}

/// Authoritative manifest of every non-`KitchenSink` file under `Sources/CubbyDesignSystem/`.
/// Each layer file owns its own entries so metadata and specimens stay co-located.
package enum DesignSystemCatalog {
    package static let entries: [DesignSystemCatalogEntry] =
        KitchenSinkTokensSection.entries
        + KitchenSinkPrimitivesSection.entries
        + KitchenSinkSurfacesSection.entries
        + KitchenSinkSummarySection.entries
        + KitchenSinkDataInkSection.entries
        + KitchenSinkMachinerySection.entries
        + KitchenSinkDomainSection.entries

    /// Every file path registered across `entries`, preserving order for duplicate detection.
    package static var allRegisteredFiles: [String] {
        entries.flatMap(\.files)
    }

    package static var renderedEntries: [DesignSystemCatalogEntry] {
        entries.filter(\.isRendered)
    }

    package static var nonVisualEntries: [DesignSystemCatalogEntry] {
        entries.filter { !$0.isRendered }
    }

    package static func entries(in layer: DesignSystemLayer) -> [DesignSystemCatalogEntry] {
        entries.filter { $0.layer == layer }
    }
}
