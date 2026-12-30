// Generated from packages/design-tokens/tokens.json. Do not edit.
import SwiftUI

package enum CubbyMetrics {
    static let radiusTray: CGFloat = 12
    static let radiusSheet: CGFloat = 12
    static let radiusWell: CGFloat = 8
    static let radiusControl: CGFloat = 8
    static let radiusPanel: CGFloat = 12
    static let radiusChip: CGFloat = 4
    static let radiusPill: CGFloat = 999
    static let space1: CGFloat = 4
    static let space2: CGFloat = 8
    static let space3: CGFloat = 12
    static let space4: CGFloat = 16
    static let space6: CGFloat = 24
    static let space8: CGFloat = 32
    static let space12: CGFloat = 48

    /// Calendar heat lenses: the share of a lens hue mixed into Sheet at each step, lightest first.
    static let heatStepsLight: [Double] = [0.10, 0.22, 0.34, 0.46, 0.58]
    static let heatStepsDark: [Double] = [0.12, 0.21, 0.30, 0.39, 0.48]

    /// The mix for heat step 1 through the last; 0 outside them.
    static func heatFraction(step: Int, colorScheme: ColorScheme) -> Double {
        let steps = colorScheme == .dark ? heatStepsDark : heatStepsLight
        return steps.indices.contains(step - 1) ? steps[step - 1] : 0
    }

    static func domainColor(_ domain: String) -> Color? {
        switch domain {
        case "plan": Color("DomainPlan")
        case "cook": Color("DomainCook")
        case "pantry": Color("DomainPantry")
        case "garden": Color("DomainGarden")
        case "house": Color("DomainHouse")
        case "purchases": Color("DomainPurchases")
        case "finance": Color("DomainFinance")
        default: nil
        }
    }

    static func domainSurfaceColor(_ domain: String) -> Color? {
        switch domain {
        case "plan": Color("DomainPlanSurface")
        case "cook": Color("DomainCookSurface")
        case "pantry": Color("DomainPantrySurface")
        case "garden": Color("DomainGardenSurface")
        case "house": Color("DomainHouseSurface")
        case "purchases": Color("DomainPurchasesSurface")
        case "finance": Color("DomainFinanceSurface")
        default: nil
        }
    }

    static func optionColor(_ token: String?) -> Color? {
        switch token {
        case "var(--interaction)", "var(--brand-interaction)": Color("AccentColor")
        case "var(--signal)", "var(--brand-signal)": Color("Signal")
        case "var(--urgency)", "var(--brand-urgency)": Color("Urgency")
        case "var(--urgency-surface)", "var(--brand-urgency-surface)": Color("UrgencySurface")
        case "var(--canvas)", "var(--brand-canvas)": Color("Canvas")
        case "var(--tray)", "var(--brand-tray)": Color("Tray")
        case "var(--surface)", "var(--brand-surface)": Color("Surface")
        case "var(--inset)", "var(--brand-inset)": Color("Inset")
        case "var(--hairline)", "var(--brand-hairline)": Color("Hairline")
        case "var(--hairline-strong)", "var(--brand-hairline-strong)": Color("HairlineStrong")
        case "var(--input-border)", "var(--brand-input-border)": Color("InputBorder")
        case "var(--input-border-hover)", "var(--brand-input-border-hover)": Color("InputBorderHover")
        case "var(--menu-focus)", "var(--brand-menu-focus)": Color("MenuFocus")
        case "var(--proposal-border)", "var(--brand-proposal-border)": Color("ProposalBorder")
        case "var(--proposal-surface)", "var(--brand-proposal-surface)": Color("ProposalSurface")
        case "var(--positive)", "var(--brand-positive)": Color("Positive")
        case "var(--warning)", "var(--brand-warning)": Color("Warning")
        case "var(--destructive)", "var(--brand-destructive)": Color("Destructive")
        case "var(--slate)", "var(--brand-slate)": Color("Slate")
        case "var(--positive-surface)", "var(--brand-positive-surface)": Color("PositiveSurface")
        case "var(--warning-surface)", "var(--brand-warning-surface)": Color("WarningSurface")
        case "var(--destructive-surface)", "var(--brand-destructive-surface)": Color("DestructiveSurface")
        case "var(--info)", "var(--brand-info)": Color("Info")
        case "var(--info-surface)", "var(--brand-info-surface)": Color("InfoSurface")
        case "var(--neutral-status)", "var(--brand-neutral-status)": Color("NeutralStatus")
        case "var(--category-1)", "var(--brand-category-1)": Color("Category1")
        case "var(--category-2)", "var(--brand-category-2)": Color("Category2")
        case "var(--category-3)", "var(--brand-category-3)": Color("Category3")
        case "var(--category-4)", "var(--brand-category-4)": Color("Category4")
        case "var(--category-5)", "var(--brand-category-5)": Color("Category5")
        case "var(--category-6)", "var(--brand-category-6)": Color("Category6")
        case "var(--category-7)", "var(--brand-category-7)": Color("Category7")
        case "var(--category-8)", "var(--brand-category-8)": Color("Category8")
        default: nil
        }
    }

    package struct ColorRoleDescriptor: Identifiable, Sendable {
        package let id: String
        package let assetName: String
    }

    package struct ColorGroupDescriptor: Identifiable, Sendable {
        package let id: String
        package let label: String
        package let rule: String
        package let roles: [ColorRoleDescriptor]
    }

    package struct MetricStep: Identifiable, Sendable {
        package let id: String
        package let value: CGFloat
    }

    package static let colorGroups: [ColorGroupDescriptor] = [
        ColorGroupDescriptor(
            id: "surfaces",
            label: "Surface ladder",
            rule: "Flatter paper-and-hairline surfaces: Canvas, Tray (sidebar/edge), Sheet, Well.",
            roles: [
                ColorRoleDescriptor(id: "canvas", assetName: "Canvas"),
                ColorRoleDescriptor(id: "tray", assetName: "Tray"),
                ColorRoleDescriptor(id: "surface", assetName: "Surface"),
                ColorRoleDescriptor(id: "inset", assetName: "Inset"),
            ]
        ),
        ColorGroupDescriptor(
            id: "neutrals",
            label: "Neutrals and ink",
            rule: "Hairlines, input borders, focus fills and text ink.",
            roles: [
                ColorRoleDescriptor(id: "foreground", assetName: "Foreground"),
                ColorRoleDescriptor(id: "foreground-secondary", assetName: "ForegroundSecondary"),
                ColorRoleDescriptor(id: "graphite-secondary", assetName: "GraphiteSecondary"),
                ColorRoleDescriptor(id: "hairline", assetName: "Hairline"),
                ColorRoleDescriptor(id: "hairline-strong", assetName: "HairlineStrong"),
                ColorRoleDescriptor(id: "input-border", assetName: "InputBorder"),
                ColorRoleDescriptor(id: "input-border-hover", assetName: "InputBorderHover"),
                ColorRoleDescriptor(id: "menu-focus", assetName: "MenuFocus"),
                ColorRoleDescriptor(id: "slate", assetName: "Slate"),
                ColorRoleDescriptor(id: "neutral-status", assetName: "NeutralStatus"),
            ]
        ),
        ColorGroupDescriptor(
            id: "domains",
            label: "Domain = Place",
            rule: "A record's home area. Never encodes condition.",
            roles: [
                ColorRoleDescriptor(id: "domain-plan", assetName: "DomainPlan"),
                ColorRoleDescriptor(id: "domain-cook", assetName: "DomainCook"),
                ColorRoleDescriptor(id: "domain-pantry", assetName: "DomainPantry"),
                ColorRoleDescriptor(id: "domain-garden", assetName: "DomainGarden"),
                ColorRoleDescriptor(id: "domain-house", assetName: "DomainHouse"),
                ColorRoleDescriptor(id: "domain-purchases", assetName: "DomainPurchases"),
                ColorRoleDescriptor(id: "domain-finance", assetName: "DomainFinance"),
                ColorRoleDescriptor(id: "domain-plan-surface", assetName: "DomainPlanSurface"),
                ColorRoleDescriptor(id: "domain-cook-surface", assetName: "DomainCookSurface"),
                ColorRoleDescriptor(id: "domain-pantry-surface", assetName: "DomainPantrySurface"),
                ColorRoleDescriptor(id: "domain-garden-surface", assetName: "DomainGardenSurface"),
                ColorRoleDescriptor(id: "domain-house-surface", assetName: "DomainHouseSurface"),
                ColorRoleDescriptor(id: "domain-purchases-surface", assetName: "DomainPurchasesSurface"),
                ColorRoleDescriptor(id: "domain-finance-surface", assetName: "DomainFinanceSurface"),
            ]
        ),
        ColorGroupDescriptor(
            id: "conditions",
            label: "Condition = State",
            rule: "Always a glyph plus a label, never colour alone.",
            roles: [
                ColorRoleDescriptor(id: "positive", assetName: "Positive"),
                ColorRoleDescriptor(id: "positive-surface", assetName: "PositiveSurface"),
                ColorRoleDescriptor(id: "warning", assetName: "Warning"),
                ColorRoleDescriptor(id: "warning-ink", assetName: "WarningInk"),
                ColorRoleDescriptor(id: "warning-surface", assetName: "WarningSurface"),
                ColorRoleDescriptor(id: "destructive", assetName: "Destructive"),
                ColorRoleDescriptor(id: "destructive-surface", assetName: "DestructiveSurface"),
                ColorRoleDescriptor(id: "info", assetName: "Info"),
                ColorRoleDescriptor(id: "info-surface", assetName: "InfoSurface"),
            ]
        ),
        ColorGroupDescriptor(
            id: "attention",
            label: "Attention = Persimmon",
            rule: "Needs You badges and live counts only.",
            roles: [
                ColorRoleDescriptor(id: "signal", assetName: "Signal"),
                ColorRoleDescriptor(id: "signal-ink", assetName: "SignalInk"),
            ]
        ),
        ColorGroupDescriptor(
            id: "urgency",
            label: "Urgency = Terracotta",
            rule: "Low stock, overdue, the telemetry now line.",
            roles: [
                ColorRoleDescriptor(id: "urgency", assetName: "Urgency"),
                ColorRoleDescriptor(id: "urgency-surface", assetName: "UrgencySurface"),
            ]
        ),
        ColorGroupDescriptor(
            id: "interaction",
            label: "Primary action, links and proposals",
            rule: "One filled CTA per view; links are emerald; proposals use a quiet 1px tinted border.",
            roles: [
                ColorRoleDescriptor(id: "interaction", assetName: "AccentColor"),
                ColorRoleDescriptor(id: "on-accent", assetName: "OnAccent"),
                ColorRoleDescriptor(id: "link", assetName: "Interaction"),
                ColorRoleDescriptor(id: "link-surface", assetName: "LinkSurface"),
                ColorRoleDescriptor(id: "proposal-border", assetName: "ProposalBorder"),
                ColorRoleDescriptor(id: "proposal-surface", assetName: "ProposalSurface"),
                ColorRoleDescriptor(id: "action-create", assetName: "ActionCreate"),
                ColorRoleDescriptor(id: "action-create-surface", assetName: "ActionCreateSurface"),
                ColorRoleDescriptor(id: "action-change", assetName: "ActionChange"),
                ColorRoleDescriptor(id: "action-change-surface", assetName: "ActionChangeSurface"),
            ]
        ),
        ColorGroupDescriptor(
            id: "work",
            label: "Work states",
            rule: "Dispatch, runs and progress meters.",
            roles: [
                ColorRoleDescriptor(id: "work-needs-ink", assetName: "WorkNeedsInk"),
                ColorRoleDescriptor(id: "work-running", assetName: "WorkRunning"),
                ColorRoleDescriptor(id: "work-done", assetName: "WorkDone"),
                ColorRoleDescriptor(id: "work-failed", assetName: "WorkFailed"),
                ColorRoleDescriptor(id: "work-stalled", assetName: "WorkStalled"),
                ColorRoleDescriptor(id: "work-stalled-mark", assetName: "WorkStalledMark"),
                ColorRoleDescriptor(id: "work-queued", assetName: "WorkQueued"),
                ColorRoleDescriptor(id: "work-paused", assetName: "WorkPaused"),
                ColorRoleDescriptor(id: "work-progress-done", assetName: "WorkProgressDone"),
            ]
        ),
        ColorGroupDescriptor(
            id: "categories",
            label: "Categories",
            rule: "Text-safe category inks and tints (4.5:1 AA).",
            roles: [
                ColorRoleDescriptor(id: "category-1", assetName: "Category1"),
                ColorRoleDescriptor(id: "category-2", assetName: "Category2"),
                ColorRoleDescriptor(id: "category-3", assetName: "Category3"),
                ColorRoleDescriptor(id: "category-4", assetName: "Category4"),
                ColorRoleDescriptor(id: "category-5", assetName: "Category5"),
                ColorRoleDescriptor(id: "category-6", assetName: "Category6"),
                ColorRoleDescriptor(id: "category-7", assetName: "Category7"),
                ColorRoleDescriptor(id: "category-8", assetName: "Category8"),
            ]
        ),
        ColorGroupDescriptor(
            id: "series",
            label: "Data-ink series",
            rule: "Rich Orchard graphical fills for bars, donuts, waffles, and dots (3:1 non-text AA).",
            roles: [
                ColorRoleDescriptor(id: "series-1", assetName: "Series1"),
                ColorRoleDescriptor(id: "series-2", assetName: "Series2"),
                ColorRoleDescriptor(id: "series-3", assetName: "Series3"),
                ColorRoleDescriptor(id: "series-4", assetName: "Series4"),
                ColorRoleDescriptor(id: "series-5", assetName: "Series5"),
                ColorRoleDescriptor(id: "series-6", assetName: "Series6"),
            ]
        ),
    ]

    package static let spaceSteps: [MetricStep] = [
        MetricStep(id: "xs", value: space1),
        MetricStep(id: "sm", value: space2),
        MetricStep(id: "md", value: space3),
        MetricStep(id: "lg", value: space4),
        MetricStep(id: "xl", value: space6),
        MetricStep(id: "xxl", value: space8),
        MetricStep(id: "xxxl", value: space12),
    ]

    package static let radiusSteps: [MetricStep] = [
        MetricStep(id: "tray", value: radiusTray),
        MetricStep(id: "sheet", value: radiusSheet),
        MetricStep(id: "well", value: radiusWell),
        MetricStep(id: "control", value: radiusControl),
        MetricStep(id: "panel", value: radiusPanel),
        MetricStep(id: "chip", value: radiusChip),
        MetricStep(id: "pill", value: radiusPill),
    ]
}
