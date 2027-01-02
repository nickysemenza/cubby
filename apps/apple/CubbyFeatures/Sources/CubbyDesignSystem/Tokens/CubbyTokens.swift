import CubbyKitCore
import SwiftUI

#if os(iOS)
    import UIKit
#elseif os(macOS)
    import AppKit
#endif

/// Sunroom Hybrid on native surfaces. Every colour is a generated Light + Warm Dark asset from
/// `packages/design-tokens/tokens.json`; geometry comes from the generated `CubbyMetrics`. Web and
/// Apple read the same values, so there is no cool-vs-warm split between platforms.
package enum CubbyTokens {
    // MARK: Flatter paper-and-hairline surfaces: Canvas, Tray (sidebar/edge), Sheet, Well.

    /// The window and screen ground.
    package static let canvas = Color("Canvas")
    /// A sidebar or edge region on the canvas (`Radius.tray`, 12pt). Never wraps inline sheets.
    package static let tray = Color("Tray")
    /// A flat sheet or card on the canvas, edged by a 1pt hairline (`Radius.sheet`, 12pt).
    package static let surface = Color("Surface")
    /// A recessed well inside a sheet, a fill with no stroke (`Radius.well`, 8pt).
    package static let well = Color("Inset")
    package static let hairline = Color("Hairline")
    package static let hairlineStrong = Color("HairlineStrong")
    /// The resting 1pt edge of text fields, pickers and other input controls.
    package static let inputBorder = Color("InputBorder")
    /// The input edge under a hovering pointer.
    package static let inputBorderHover = Color("InputBorderHover")
    /// The fill behind the focused or highlighted row of a menu or picker.
    package static let menuFocus = Color("MenuFocus")
    /// The quiet 1pt edge of an unconfirmed proposal.
    package static let proposalBorder = Color("ProposalBorder")
    /// The subtle tint behind an unconfirmed proposal.
    package static let proposalSurface = Color("ProposalSurface")

    // MARK: Ink.

    package static let foreground = Color("Foreground")
    package static let foregroundSecondary = Color("ForegroundSecondary")
    /// Muted metadata and captions.
    package static let graphiteSecondary = Color("GraphiteSecondary")

    // MARK: Interaction and attention.

    /// Links, selection and inline interaction: the shared Orchard green.
    package static let interaction = Color("Interaction")
    package static let linkSurface = Color("LinkSurface")
    /// Primary calls to action: forest green in Light, mint in Warm Dark.
    package static let cta = Color("AccentColor")
    /// Text and glyphs on a `cta` fill: white on forest, near-black on mint.
    package static let onAccent = Color("OnAccent")
    /// Text and glyphs on an `interaction` fill. The Warm Dark link is a light green, so dark mode
    /// flips to black for contrast; light mode stays white.
    ///
    /// UIKit and AppKit resolve a dynamic colour on whatever thread draws, so the provider must
    /// be `nonisolated`: a closure written inline here inherits the module's MainActor isolation
    /// and traps in `dispatch_assert_queue_fail` when resolved off the main thread
    /// (CUBBY-APPLE-98).
    #if os(iOS)
        package static let onInteraction = Color(uiColor: UIColor(dynamicProvider: onInteractionInk))

        private nonisolated static func onInteractionInk(_ traits: UITraitCollection) -> UIColor {
            traits.userInterfaceStyle == .dark ? .black : .white
        }
    #else
        package static let onInteraction = Color(
            nsColor: NSColor(name: nil, dynamicProvider: onInteractionInk))

        private nonisolated static func onInteractionInk(_ appearance: NSAppearance) -> NSColor {
            appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? .black : .white
        }
    #endif
    /// Persimmon: Needs You badges and live counts only, always with `signalInk`.
    package static let signal = Color("Signal")
    package static let signalInk = Color("SignalInk")
    /// Persimmon-terracotta: low-stock countdowns, overdue work and "now" lines.
    package static let urgency = Color("Urgency")
    package static let urgencySurface = Color("UrgencySurface")

    // MARK: Condition.

    package static let positive = Color("Positive")
    /// Text and glyphs on a `positive` fill: white in Light, near-black in Warm Dark.
    package static let onPositive = Color("OnAccent")
    package static let positiveSurface = Color("PositiveSurface")
    package static let warning = Color("Warning")
    package static let warningInk = Color("WarningInk")
    package static let warningSurface = Color("WarningSurface")
    package static let destructive = Color("Destructive")
    package static let destructiveSurface = Color("DestructiveSurface")
    package static let info = Color("Info")
    package static let infoSurface = Color("InfoSurface")
    package static let neutralStatus = Color("NeutralStatus")

    /// Work state and progress. Needs You is persimmon with high-contrast ink; the rest are condition hues.
    package enum Work {
        package static let needs = CubbyTokens.signal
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

    /// Action outcome channel (`ActionChip`): pending create, link, and change writes.
    package enum Action {
        package static let create = Color("ActionCreate")
        package static let createSurface = Color("ActionCreateSurface")
        package static let change = Color("ActionChange")
        package static let changeSurface = Color("ActionChangeSurface")
        package static let slate = Color("Slate")
    }

    /// Near-white plate behind logos in dark mode so marks read as tiles rather than harsh holes.
    package static let mediaPlate = Color(white: 0.93)

    /// Kinds that are not states: cycled in declaration order (`colorizeEnumOptions`).
    package static let categoryRamp: [Color] = (1...8).map { Color("Category\($0)") }

    // MARK: Geometry.

    package enum Radius {
        package static let tray = CubbyMetrics.radiusTray
        package static let sheet = CubbyMetrics.radiusSheet
        package static let well = CubbyMetrics.radiusWell
        package static let control = CubbyMetrics.radiusControl
        package static let chip = CubbyMetrics.radiusChip
    }

    package static let hairlineWidth: CGFloat = 1

    /// The strict 4/8/12/16/24/32/48 rhythm. Density never shrinks a phone target below 44pt.
    package enum Space {
        package static let xs = CubbyMetrics.space1
        package static let sm = CubbyMetrics.space2
        package static let md = CubbyMetrics.space3
        package static let lg = CubbyMetrics.space4
        package static let xl = CubbyMetrics.space6
        package static let xxl = CubbyMetrics.space8
        package static let xxxl = CubbyMetrics.space12
    }

    #if os(iOS)
        package static let sectionGap = Space.sm
        package static let sheetInset = Space.sm
    #else
        package static let sectionGap = Space.lg
        package static let sheetInset = Space.lg
    #endif

    /// Minimum interactive height on phone.
    package static let touchTarget: CGFloat = 44
    /// Minimum interactive size on this platform: 44pt for touch, 24pt for a pointer (WCAG 2.5.8).
    #if os(macOS)
        package static let hitTarget: CGFloat = 24
    #else
        package static let hitTarget: CGFloat = 44
    #endif
    /// Ink density, web's desktop metrics on Mac and the touch target on iOS. A control or text
    /// input is at least `controlHeight` tall (28pt Mac, 44pt iOS); a list, table or checklist row
    /// at least `rowHeight` (34pt Mac, 44pt iOS). Rows and controls grow with Dynamic Type.
    #if os(macOS)
        package static let controlHeight: CGFloat = 28
        package static let rowHeight: CGFloat = 34
    #else
        package static let controlHeight: CGFloat = touchTarget
        package static let rowHeight: CGFloat = touchTarget
    #endif
    /// The accent ring drawn inside a focused input's edge (web's 2px focus ring).
    package static let focusRingWidth: CGFloat = 2
    /// Detail column reading width on Mac.
    package static let readingWidth: CGFloat = 720

    /// Calendar heat lenses: five binned steps of one lens hue mixed into Sheet, lightest first
    /// (`heat-steps` in the shared tokens). 0 outside the steps.
    package static let heatStepCount = CubbyMetrics.heatStepsLight.count
    package static func heatFraction(step: Int, colorScheme: ColorScheme) -> Double {
        CubbyMetrics.heatFraction(step: step, colorScheme: colorScheme)
    }

    /// A design token's generated colour asset by name (`CalendarKindSpec.ColorToken.asset`).
    package static func asset(_ name: String) -> Color { Color(name) }

    /// A server option's colour token. The generated map sends `--interaction` to the CTA asset;
    /// links and selection on native read the `interaction` role instead, so an option tinted
    /// "interaction" matches the rest of the app.
    package static func optionColor(_ token: String?) -> Color? {
        switch token {
        case "var(--interaction)", "var(--brand-interaction)": interaction
        default: CubbyMetrics.optionColor(token)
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

    /// Domain = place: the hue on sidebar dots, monograms and section chips.
    package var color: Color { CubbyMetrics.domainColor(rawValue) ?? .secondary }

    /// The quiet tinted ground behind a domain's monogram or header chip.
    package var surface: Color { CubbyMetrics.domainSurfaceColor(rawValue) ?? CubbyTokens.well }

    /// The group glyph, used where a domain itself is the subject (a Browse header, a Mac sidebar
    /// row) rather than one entity within it.
    package var symbol: CubbyIcon { wayfinding.icon }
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

/// Sunroom type: SF Pro and SF Mono through Dynamic Type text styles, so every size scales.
package extension Font {
    /// Dashboard and sign-in identity (Mac Today, Login), and a record title on Mac.
    static let cubbyDisplay = Font.largeTitle.weight(.semibold)
    /// Editorial serif display title for curated Summary presentations (Apple New York).
    static let cubbyEditorialDisplay = Font.system(.title, design: .serif).weight(.semibold)
    /// Editorial serif section and card titles in curated Summary presentations.
    static let cubbyEditorialHeadline = Font.system(.title3, design: .serif).weight(.semibold)
    /// Editorial serif story prose and headnotes in curated Summary presentations.
    static let cubbyEditorialBody = Font.system(.body, design: .serif)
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

package extension View {
    /// Shared row inset and section spacing for native List and Form content. An iOS grouped
    /// List already insets its sections from the screen edge, so only the Mac adds a horizontal
    /// scroll-content margin; stacking one on iOS doubled the gutter on a phone.
    func cubbySectionStyle() -> some View {
        self
            .listRowInsets(
                EdgeInsets(
                    top: 2, leading: CubbyTokens.Space.md,
                    bottom: 2, trailing: CubbyTokens.Space.md)
            )
            #if os(iOS)
                .listSectionSpacing(CubbyTokens.sectionGap)
            #else
                .contentMargins(.horizontal, CubbyTokens.Space.md, for: .scrollContent)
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
