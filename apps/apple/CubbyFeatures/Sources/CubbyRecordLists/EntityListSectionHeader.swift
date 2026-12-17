import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// The pinned header of one grouped-list section: a disclosure button with its label and its
/// count over the whole filtered set, and the server's totals for summed rail columns at the
/// rail's own widths, so totals align with the values beneath them. When the grouped field
/// declares a filter, the ••• menu offers "Filter to this" (keep only this section) and "Hide"
/// (keep the grouping, drop this section).
package struct EntityListSectionHeader: View {
    /// Each action is present only when the list can express it.
    package struct Actions {
        package var filter: (() -> Void)?
        package var hide: (() -> Void)?
        /// Collapses or expands the section; nil draws a header that cannot collapse.
        package var toggle: (() -> Void)?
        package var collapsed: Bool

        package init(
            filter: (() -> Void)? = nil, hide: (() -> Void)? = nil, toggle: (() -> Void)? = nil,
            collapsed: Bool = false
        ) {
            self.filter = filter
            self.hide = hide
            self.toggle = toggle
            self.collapsed = collapsed
        }

        package var hasMenu: Bool { filter != nil || hide != nil }
    }

    package let section: EntityListSection
    package let entity: EntityKey
    package var icon: CubbyIcon? = nil
    package var actions = Actions()
    /// One cell per rail column; a column without a server total keeps its width blank.
    package var totals: [RecordRailCell] = []
    /// Wide enough for either chevron, so labels stay aligned as sections toggle.
    @ScaledMetric(relativeTo: .caption) private var chevronWidth: CGFloat = 12

    private var identifier: String { "browse.\(entity.rawValue).section.\(section.id)" }

    package var body: some View {
        HStack(spacing: CubbyTokens.Space.sm) {
            if let toggle = actions.toggle {
                Button(action: toggle) {
                    title.frame(minHeight: minHeight).contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
                .accessibilityElement(children: .combine)
                .accessibilityAddTraits(.isHeader)
                .accessibilityValue(actions.collapsed ? "Collapsed" : "Expanded")
                .accessibilityHint(actions.collapsed ? "Expands the section" : "Collapses the section")
                .accessibilityIdentifier(identifier)
            } else {
                title
                    .accessibilityElement(children: .combine)
                    .accessibilityAddTraits(.isHeader)
                    .accessibilityIdentifier(identifier)
            }
            if actions.hasMenu { menu }
            Spacer(minLength: 0)
            RecordRailTotals(cells: totals)
        }
        // A list section header dims its content's hierarchical styles, and a Menu label (unlike
        // a Button's) does not reset them; anchor the hierarchy so the label reads as primary.
        .foregroundStyle(Color.primary)
        .padding(.leading, CubbyTokens.Space.md + CGFloat(section.depth) * CubbyTokens.Space.md)
        .padding(.trailing, CubbyTokens.Space.md)
        .padding(.vertical, CubbyTokens.Space.xs)
        .frame(maxWidth: .infinity, minHeight: minHeight, alignment: .leading)
        .background {
            if section.depth > 0 {
                CubbyTokens.inset
            } else {
                Rectangle().fill(.bar)
            }
        }
        .overlay(alignment: .bottom) {
            if section.isParentGroup {
                CubbyTokens.hairline.frame(height: CubbyTokens.hairlineWidth)
            }
        }
        // The rest of the band toggles too; its buttons keep their own taps.
        .contentShape(Rectangle())
        .onTapGesture { actions.toggle?() }
    }

    private var title: some View {
        HStack(spacing: CubbyTokens.Space.sm) {
            if actions.toggle != nil {
                Image(actions.collapsed ? .chevronRight : .chevronDown)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Color.secondary)
                    .frame(width: chevronWidth)
                    .accessibilityHidden(true)
            }
            Group {
                if let icon {
                    AttributeLabel(section.label, icon: icon)
                } else {
                    Text(section.label)
                }
            }
            .font(
                section.isParentGroup
                    ? .subheadline.weight(.bold)
                    : section.depth > 0 ? .subheadline.weight(.medium) : .subheadline.weight(.semibold)
            )
            .foregroundStyle(Color.primary)
            Text(ValueFormat.count(section.count))
                .font(.caption)
                .monospacedDigit()
                .foregroundStyle(Color.secondary)
        }
        .accessibilityLabel("\(section.fullLabel), \(ValueFormat.count(section.count))")
    }

    private var menu: some View {
        Menu {
            if let filter = actions.filter {
                Button("Filter to this", systemImage: CubbyIcon.filter.systemName, action: filter)
                    .accessibilityIdentifier("\(identifier).filter")
            }
            if let hide = actions.hide {
                Button("Hide", systemImage: CubbyIcon.hide.systemName, action: hide)
                    .accessibilityIdentifier("\(identifier).hide")
            }
        } label: {
            Image(.more)
                .font(.caption)
                .foregroundStyle(Color.secondary)
                .frame(minWidth: minHeight, minHeight: minHeight)
                .contentShape(Rectangle())
        }
        .menuStyle(.button)
        .buttonStyle(.borderless)
        .menuIndicator(.hidden)
        .fixedSize()
        .accessibilityLabel("Actions for \(section.fullLabel)")
        .accessibilityHint("Filters to or hides this section")
        .accessibilityIdentifier("\(identifier).actions")
    }

    /// A compact 28-point header; one with controls keeps the 44-point phone target.
    private var minHeight: CGFloat {
        #if os(iOS)
            actions.toggle != nil || actions.hasMenu ? CubbyTokens.touchTarget : 28
        #else
            28
        #endif
    }
}

/// Rail totals flush at the trailing edge over the values they sum; columns without totals
/// take no horizontal width. At accessibility sizes totals read as one labeled line instead.
struct RecordRailTotals: View {
    let cells: [RecordRailCell]
    @Environment(\.dynamicTypeSize) private var textSize

    private var visible: [RecordRailCell] { cells.filter { $0.value != nil } }

    var body: some View {
        if !visible.isEmpty {
            if textSize.isAccessibilitySize {
                Text(
                    visible.compactMap { cell in cell.value.map { "\(cell.label) \($0)" } }
                        .joined(separator: " · ")
                )
                .font(.caption.weight(.semibold))
                .monospacedDigit()
            } else {
                HStack(spacing: CubbyTokens.Space.sm) {
                    ForEach(visible) { cell in
                        if let value = cell.value {
                            Text(value)
                                .font(.caption.weight(.semibold))
                                .monospacedDigit()
                                .lineLimit(1)
                                .minimumScaleFactor(0.85)
                                .accessibilityLabel("\(cell.label) total \(value)")
                        }
                    }
                }
            }
        }
    }
}

/// An ungrouped list's count line: "8 products" (and "filtered"), with the summed rail columns'
/// totals aligned over their columns. There is no group label to show, so it is not a header.
struct EntityListSummary: View {
    let text: String
    var totals: [RecordRailCell] = []
    @Environment(\.dynamicTypeSize) private var textSize

    var body: some View {
        let layout =
            textSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2))
            : AnyLayout(HStackLayout(spacing: CubbyTokens.Space.sm))
        layout {
            Text(text)
                .font(.caption)
                .lineLimit(textSize.isAccessibilitySize ? nil : 1)
                .truncationMode(.tail)
            if !textSize.isAccessibilitySize { Spacer(minLength: 0) }
            RecordRailTotals(cells: totals)
        }
        .foregroundStyle(.secondary)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}
