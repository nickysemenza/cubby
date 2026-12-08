// Generated from packages/design-tokens/tokens.json. Do not edit.
import SwiftUI

enum CubbyMetrics {
    static let radiusTray: CGFloat = 18
    static let radiusSheet: CGFloat = 13
    static let radiusWell: CGFloat = 9
    static let radiusControl: CGFloat = 9
    static let radiusPanel: CGFloat = 13
    static let radiusChip: CGFloat = 7
    static let radiusPill: CGFloat = 999
    static let space1: CGFloat = 4
    static let space2: CGFloat = 8
    static let space3: CGFloat = 12
    static let space4: CGFloat = 16
    static let space5: CGFloat = 20
    static let space6: CGFloat = 24

    /// Reserved exclusively for unconfirmed AI/machinery proposals.
    static let iridescentProposalStops: [Color] = [
        Color(.sRGB, red: 245 / 255, green: 158 / 255, blue: 107 / 255),
        Color(.sRGB, red: 242 / 255, green: 215 / 255, blue: 99 / 255),
        Color(.sRGB, red: 126 / 255, green: 219 / 255, blue: 139 / 255),
        Color(.sRGB, red: 110 / 255, green: 168 / 255, blue: 255 / 255),
        Color(.sRGB, red: 195 / 255, green: 139 / 255, blue: 255 / 255),
        Color(.sRGB, red: 245 / 255, green: 158 / 255, blue: 107 / 255),
    ]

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
}
