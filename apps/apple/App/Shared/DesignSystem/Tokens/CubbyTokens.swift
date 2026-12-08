import CubbyKit
import SwiftUI

#if os(iOS)
    import UIKit
#elseif os(macOS)
    import AppKit
#endif

/// Sunroom Hybrid on native surfaces. Every colour is a generated Light + Warm Dark asset from
/// `packages/design-tokens/tokens.json`; geometry comes from the generated `CubbyMetrics`. Web and
/// Apple read the same values, so there is no cool-vs-warm split between platforms.
enum CubbyTokens {
    // MARK: Concentric surface ladder: Canvas → Tray → Sheet → Well.

    /// The window and screen ground.
    static let canvas = Color("Canvas")
    /// A grouped region sitting on the canvas (18pt radius).
    static let tray = Color("Tray")
    /// A sheet or card inside a tray (13pt radius).
    static let surface = Color("Surface")
    /// A recessed well inside a sheet (9pt radius).
    static let well = Color("Inset")
    /// The same well, under its older name for list and field backgrounds.
    static let inset = well
    static let hairline = Color("Hairline")
    static let hairlineStrong = Color("HairlineStrong")

    // MARK: Ink.

    static let foreground = Color("Foreground")
    static let foregroundSecondary = Color("ForegroundSecondary")
    /// Muted metadata and captions.
    static let graphiteSecondary = Color("GraphiteSecondary")

    // MARK: Interaction and attention.

    /// Links, selection and inline interaction: the shared link blue.
    static let interaction = Color("Interaction")
    static let linkSurface = Color("LinkSurface")
    /// Primary calls to action: pine in light, citron in Warm Dark.
    static let cta = Color("AccentColor")
    /// Text and glyphs on a `cta` fill.
    static let onAccent = Color("OnAccent")
    /// Text and glyphs on an `interaction` fill. The Warm Dark link is a light blue, so dark mode
    /// flips to black for contrast; light mode stays white.
    #if os(iOS)
        static let onInteraction = Color(
            uiColor: UIColor { $0.userInterfaceStyle == .dark ? .black : .white })
    #else
        static let onInteraction = Color(
            nsColor: NSColor(name: nil) { appearance in
                appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? .black : .white
            })
    #endif
    /// Citron: Needs You badges and live counts only, always with `signalInk`.
    static let signal = Color("Signal")
    static let signalInk = Color("SignalInk")
    /// Terracotta: low-stock countdowns, overdue work and "now" lines.
    static let urgency = Color("Urgency")
    static let urgencySurface = Color("UrgencySurface")

    // MARK: Condition.

    static let positive = Color("Positive")
    static let positiveSurface = Color("PositiveSurface")
    static let warning = Color("Warning")
    static let warningInk = Color("WarningInk")
    static let warningSurface = Color("WarningSurface")
    static let destructive = Color("Destructive")
    static let destructiveSurface = Color("DestructiveSurface")
    static let info = Color("Info")
    static let infoSurface = Color("InfoSurface")
    static let neutralStatus = Color("NeutralStatus")

    /// Work state and progress. Needs You is citron with dark ink; the rest are condition hues.
    enum Work {
        static let needs = CubbyTokens.signal
        static let needsInk = Color("WorkNeedsInk")
        static let running = Color("WorkRunning")
        static let done = Color("WorkDone")
        static let failed = Color("WorkFailed")
        static let stalled = Color("WorkStalled")
        static let stalledMark = Color("WorkStalledMark")
        static let queued = Color("WorkQueued")
        static let paused = Color("WorkPaused")
        static let progressDone = Color("WorkProgressDone")
    }

    /// Kinds that are not states: cycled in declaration order (`colorizeEnumOptions`).
    static let categoryRamp: [Color] = (1...8).map { Color("Category\($0)") }

    // MARK: Geometry.

    enum Radius {
        static let tray = CubbyMetrics.radiusTray
        static let sheet = CubbyMetrics.radiusSheet
        static let well = CubbyMetrics.radiusWell
        static let control = CubbyMetrics.radiusControl
        static let chip = CubbyMetrics.radiusChip
    }

    static let radiusControl = CubbyMetrics.radiusControl
    static let radiusPanel = CubbyMetrics.radiusPanel
    static let radiusChip = CubbyMetrics.radiusChip
    static let hairlineWidth: CGFloat = 1

    /// The 4/8/12/16/20/24 rhythm. Density never shrinks a phone target below 44pt.
    enum Space {
        static let xs = CubbyMetrics.space1
        static let sm = CubbyMetrics.space2
        static let md = CubbyMetrics.space3
        static let lg = CubbyMetrics.space4
        static let xl = CubbyMetrics.space5
        static let xxl = CubbyMetrics.space6
    }

    /// Minimum interactive height on phone.
    static let touchTarget: CGFloat = 44
    /// Minimum interactive size on this platform: 44pt for touch, 24pt for a pointer (WCAG 2.5.8).
    #if os(macOS)
        static let hitTarget: CGFloat = 24
    #else
        static let hitTarget: CGFloat = 44
    #endif
    /// Detail column reading width on Mac.
    static let readingWidth: CGFloat = 720

    /// A server option's colour token. The generated map sends `--interaction` to the CTA asset;
    /// links and selection on native read the `interaction` role instead, so an option tinted
    /// "interaction" matches the rest of the app.
    static func optionColor(_ token: String?) -> Color? {
        switch token {
        case "var(--interaction)", "var(--brand-interaction)": interaction
        default: CubbyMetrics.optionColor(token)
        }
    }
}

/// The same seven manifest domains appear in native and web navigation.
enum AppDomain: String, CaseIterable, Identifiable {
    case plan, cook, pantry, garden, house, purchases, finance

    static var allCases: [AppDomain] {
        SidebarManifest.sections.compactMap { $0.domain.map(AppDomain.init) }
    }

    var id: String { rawValue }

    /// The manifest's own line, whose title and glyph are generated from
    /// `WAYFINDING_DOMAIN_PRESENTATION` so native and web name every domain alike.
    var wayfinding: WayfindingDomain {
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

    var title: String { wayfinding.title }

    /// Domain = place: the hue on sidebar dots, monograms and section chips.
    var color: Color { CubbyMetrics.domainColor(rawValue) ?? .secondary }

    /// The quiet tinted ground behind a domain's monogram or header chip.
    var surface: Color { CubbyMetrics.domainSurfaceColor(rawValue) ?? CubbyTokens.well }

    /// The group glyph, used where a domain itself is the subject (a Browse header, a Mac sidebar
    /// row) rather than one entity within it.
    var symbol: String { wayfinding.sfSymbol }
}

extension AppDomain {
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

extension EntityKey {
    /// Which domain line an entity belongs to, from `presentation.domain` in the entity
    /// declarations. An entity on no line (image) files under House.
    var domain: AppDomain {
        EntityCatalog[self].domain.map(AppDomain.init) ?? .house
    }
}

/// Sunroom type: SF Pro and SF Mono through Dynamic Type text styles, so every size scales.
extension Font {
    /// Dashboard and sign-in identity (Mac Today, Login), and a record title on Mac.
    static let cubbyDisplay = Font.largeTitle.weight(.semibold)
    /// Page identity and major regions.
    static let cubbyHeadline = Font.title2.weight(.semibold)
    /// Trays, rows, and section titles.
    static let cubbyTitle = Font.subheadline.weight(.semibold)
    /// Explanations and continuous reading.
    static let cubbyBody = Font.body
    /// Quantities, money, dates, and aligned comparison values.
    static let cubbyData = Font.body.monospacedDigit()
    /// Hero KPI figures: regular weight, mono, tabular.
    static let cubbyFigure = Font.title.monospaced().weight(.regular)
    /// Compact metadata, sentence case.
    static let cubbyLabel = Font.caption.weight(.medium)
    /// Shortcodes and raw payloads: the second voice, and only ever for codes.
    static let cubbyCode = Font.footnote.monospaced()
}

extension View {
    /// Shared row inset and section spacing for native List and Form content.
    func cubbySectionStyle() -> some View {
        self
            .listRowInsets(
                EdgeInsets(
                    top: 2, leading: CubbyTokens.Space.md,
                    bottom: 2, trailing: CubbyTokens.Space.md)
            )
            .contentMargins(.horizontal, CubbyTokens.Space.md, for: .scrollContent)
            #if os(iOS)
                .listSectionSpacing(.compact)
            #endif
    }

    /// Shared detail chrome: a compact canvas around native rows, with system text scaling.
    func cubbyDetailDensity() -> some View {
        self
            #if os(iOS)
                .environment(\.defaultMinListRowHeight, 30)
            #endif
            .cubbySectionStyle()
    }
}

extension Color {
    init(hex: UInt32) {
        self.init(
            .sRGB,
            red: Double((hex >> 16) & 0xFF) / 255,
            green: Double((hex >> 8) & 0xFF) / 255,
            blue: Double(hex & 0xFF) / 255
        )
    }
}
