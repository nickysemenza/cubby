import CubbyKit
import SwiftUI

#if os(iOS)
    import UIKit
#elseif os(macOS)
    import AppKit
#endif

/// Shared brand decisions on native surfaces. Controls, navigation, and text sizing remain SwiftUI.
package enum FieldGuideTokens {
    #if os(iOS)
        package static let canvas = Color(uiColor: .systemGroupedBackground)
        package static let surface = Color(uiColor: .secondarySystemGroupedBackground)
        package static let inset = Color(uiColor: .tertiarySystemGroupedBackground)
        package static let hairline = Color(uiColor: .separator)
    #else
        package static let canvas = Color(nsColor: .windowBackgroundColor)
        package static let surface = Color(nsColor: .controlBackgroundColor)
        package static let inset = Color(nsColor: .underPageBackgroundColor)
        package static let hairline = Color(nsColor: .separatorColor)
    #endif
    package static let graphite = Color.primary
    package static let graphiteSecondary = Color.secondary

    // Interaction and attention are separate roles. The accent is the web's Warm neutral link
    // blue; `Work` holds the same palette's state and progress colours. Surfaces and text stay
    // system colours.
    package static let interaction = Color("Interaction")
    /// Text and glyphs on an `interaction` fill. The dark interaction is a light periwinkle, so
    /// white on it measured ~2.3:1; dark mode flips to black (>7:1). Light mode stays white.
    #if os(iOS)
        package static let onInteraction = Color(
            uiColor: UIColor { $0.userInterfaceStyle == .dark ? .black : .white })
    #else
        package static let onInteraction = Color(
            nsColor: NSColor(name: nil) { appearance in
                appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? .black : .white
            })
    #endif
    package static let signal = Color("Signal")

    // Condition.
    package static let positive = Color("Positive")
    package static let warning = Color("Warning")
    package static let destructive = Color("Destructive")
    package static let info = Color("Info")
    package static let neutralStatus = Color("NeutralStatus")

    /// Work state and progress, from the web Warm neutral palette. Dark values are lightened to
    /// keep at least 4.5:1 against the dark system backgrounds; light values clear it on white.
    package enum Work {
        package static let needs = FieldGuideTokens.interaction
        package static let needsInk = Color("WorkNeedsInk")
        package static let running = Color("WorkRunning")
        package static let done = Color("WorkDone")
        package static let failed = Color("WorkFailed")
        package static let stalled = Color("WorkStalled")
        package static let stalledMark = Color("WorkStalledMark")
        package static let queued = Color("WorkQueued")
        package static let paused = Color("WorkPaused")
        package static let progressDone = Color("WorkProgressDone")
    }

    /// Kinds that are not states: cycled in declaration order (`colorizeEnumOptions`).
    package static let categoryRamp: [Color] = (1...8).map { Color("Category\($0)") }

    // Geometry comes from the same source as web CSS.
    package static let radiusControl = FieldGuideMetrics.radiusControl
    package static let radiusPanel = FieldGuideMetrics.radiusPanel
    package static let radiusChip = FieldGuideMetrics.radiusChip
    package static let hairlineWidth: CGFloat = 1

    /// The compact 4/8/12/16 rhythm, so screen edges and section gaps stay tight. Web's
    /// `space-4`/`space-6` repeat `space-3`/`space-5`; native keeps one name per value. Density
    /// never shrinks a phone target below 44pt.
    package enum Space {
        package static let xs = FieldGuideMetrics.space1
        package static let sm = FieldGuideMetrics.space2
        package static let md = FieldGuideMetrics.space3
        package static let xl = FieldGuideMetrics.space5
    }

    /// Minimum interactive height on phone.
    package static let touchTarget: CGFloat = 44
    /// Minimum interactive size on this platform: 44pt for touch, 24pt for a pointer (WCAG 2.5.8).
    #if os(macOS)
        package static let hitTarget: CGFloat = 24
    #else
        package static let hitTarget: CGFloat = 44
    #endif
    /// Detail column reading width on Mac.
    package static let readingWidth: CGFloat = 720

    /// A server option's colour token. The generated `FieldGuideMetrics` maps `--interaction` to
    /// the asset catalog's AccentColor (graphite); links and selection on native read the blue
    /// `interaction` role instead, so an option tinted "interaction" matches the rest of the app.
    package static func optionColor(_ token: String?) -> Color? {
        switch token {
        case "var(--interaction)", "var(--brand-interaction)": interaction
        default: FieldGuideMetrics.optionColor(token)
        }
    }
}

/// The same seven manifest domains appear in native and web navigation.
package enum AppDomain: String, CaseIterable, Identifiable {
    case plan, cook, pantry, garden, house, purchases, finance

    package static var allCases: [AppDomain] {
        SidebarManifest.sections.compactMap { $0.domain.map(AppDomain.init) }
    }

    package var id: String { rawValue }

    /// The manifest's own line, whose title and glyph are generated from
    /// `WAYFINDING_DOMAIN_PRESENTATION` so native and web name every domain alike.
    package var wayfinding: WayfindingDomain {
        switch self {
        case .plan: .plan
        case .cook: .cook
        case .pantry: .pantry
        case .garden: .garden
        case .house: .house
        case .purchases: .purchases
        case .finance: .finance
        }
    }

    package var title: String { wayfinding.title }

    package var color: Color { FieldGuideMetrics.domainColor(rawValue) ?? .secondary }

    /// The group glyph, used where a domain itself is the subject (a Browse header, a Mac sidebar
    /// row) rather than one entity within it.
    package var symbol: String { wayfinding.sfSymbol }
}

package extension AppDomain {
    init(_ domain: WayfindingDomain) {
        self =
            switch domain {
            case .plan: .plan
            case .cook: .cook
            case .pantry: .pantry
            case .garden: .garden
            case .house: .house
            case .purchases: .purchases
            case .finance: .finance
            }
    }
}

package extension EntityKey {
    /// Which domain line an entity belongs to, from `presentation.domain` in the entity
    /// declarations. An entity on no line (image) files under House.
    var domain: AppDomain {
        EntityCatalog[self].domain.map(AppDomain.init) ?? .house
    }
}

/// Native text styles preserve system typography and Dynamic Type.
package extension Font {
    /// Dashboard and sign-in identity (Mac Today, Login), and a record title on Mac.
    static let fieldGuideDisplay = Font.largeTitle.weight(.semibold)
    /// Page identity and major regions.
    static let fieldGuideHeadline = Font.title2.weight(.semibold)
    /// Panels, rows, and section titles.
    static let fieldGuideTitle = Font.subheadline.weight(.semibold)
    /// Explanations and continuous reading.
    static let fieldGuideBody = Font.body
    /// Quantities, money, dates, and aligned comparison values.
    static let fieldGuideData = Font.body.monospacedDigit()
    /// Compact metadata, sentence case.
    static let fieldGuideLabel = Font.caption.weight(.medium)
    /// Shortcodes and raw payloads: the second voice, and only ever for codes.
    static let fieldGuideCode = Font.footnote.monospaced()
}

package extension Color {
    init(hex: UInt32) {
        self.init(
            .sRGB,
            red: Double((hex >> 16) & 0xFF) / 255,
            green: Double((hex >> 8) & 0xFF) / 255,
            blue: Double(hex & 0xFF) / 255
        )
    }
}
