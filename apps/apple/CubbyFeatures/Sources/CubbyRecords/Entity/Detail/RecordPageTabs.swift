import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// Which sections a record page's main column draws under each tab, and which tab a link must open.
enum RecordPageTabs {
    static let overview = "__overview__"
    static let all = "__all__"

    struct Drawn: Identifiable, Equatable {
        var id: String { section.id }
        let section: DetailPagePlanner.PlannedSection
        /// Every row, unfolded: its own tab or All.
        let full: Bool
        /// Mounted for its state, not drawn.
        let hidden: Bool
    }

    /// `tab`, or Overview once the plan no longer has it.
    static func current(_ tab: String, in plan: DetailPagePlanner.Plan) -> String {
        tab == all || (plan.tabs + plan.moreTabs).contains { $0.id == tab } ? tab : overview
    }

    /// The main column under `tab`, in one list whatever the tab, so a section that keeps state
    /// keeps its identity from Overview to All to another tab.
    static func drawn(
        _ plan: DetailPagePlanner.Plan, page: RecordPageSpec, tab: String
    ) -> [Drawn] {
        let tab = current(tab, in: plan)
        let inMain = Set(plan.main.map(\.id))
        let kept = Set(page.sections.filter(staysMounted).map(\.id))
        let elsewhere = (plan.tabs + plan.moreTabs).filter { !inMain.contains($0.id) }
        return (plan.main + elsewhere).compactMap { section in
            let full = tab == all || tab == section.id
            let shown = full || (tab == overview && inMain.contains(section.id))
            guard shown || kept.contains(section.id) else { return nil }
            return Drawn(section: full ? section.asFullTab : section, full: full, hidden: !shown)
        }
    }

    /// A workflow section holds a member's unfinished work, and a section that reads for itself is
    /// the only one that can say its data changed. Both outlive a tab switch, outside the side
    /// column, which every tab shows.
    static func staysMounted(_ section: RecordPageSection) -> Bool {
        guard section.weight != .reference, case .custom(_, let workflow, _) = section.body else {
            return false
        }
        return workflow || RecordPageLoadStore.reportsItself(section)
    }

    /// The tab to be on for `section` to be drawn, staying on `tab` where that already draws it.
    /// A hidden section is drawn wherever it goes once revealed.
    static func tab(showing section: RecordPageSection, from tab: String) -> String {
        if tab == all || tab == section.id { return tab }
        if section.tab { return section.id }
        // The side column stands beside every tab.
        return section.weight == .reference ? tab : overview
    }
}

extension View {
    /// Takes the view off screen, out of reach and out of the layout without unmounting it.
    func keptMounted(hidden: Bool) -> some View {
        self
            .frame(height: hidden ? 0 : nil, alignment: .top)
            .opacity(hidden ? 0 : 1)
            .allowsHitTesting(!hidden)
            .disabled(hidden)
            .accessibilityHidden(hidden)
    }
}

extension EnvironmentValues {
    /// Whether a folded section keeps its body mounted, so closing it never drops unfinished work.
    @Entry var keepsFoldedContent = false
}
