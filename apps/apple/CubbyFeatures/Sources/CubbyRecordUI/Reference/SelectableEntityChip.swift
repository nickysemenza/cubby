import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// One record offered as a choice, drawn as web's `EntityRefLink` pill: the record's mark and
/// name in a chip that shows whether it is the chosen one. Selected reads as an interaction-tinted
/// fill and border with the `isSelected` trait; unselected is a quiet outlined chip. The tap only
/// chooses — opening the record is its context menu, so choosing never navigates away.
package struct SelectableEntityChip: View {
    package let reference: RecordReference
    package let selected: Bool
    /// The type prefix ("RCP", "ING") for option groups that mix entity kinds.
    package var showsTypeCode = false
    /// A trailing quantity or value ("2 tsp").
    package var fact: String? = nil
    /// A trailing tag ("default").
    package var badge: String? = nil
    package var disabled = false
    /// Set to `false` in preview sandboxes so synthetic refs don't push live API detail routes.
    package var allowsOpenRecord = true
    package let onSelect: () -> Void

    package init(
        reference: RecordReference,
        selected: Bool,
        showsTypeCode: Bool = false,
        fact: String? = nil,
        badge: String? = nil,
        disabled: Bool = false,
        allowsOpenRecord: Bool = true,
        onSelect: @escaping () -> Void
    ) {
        self.reference = reference
        self.selected = selected
        self.showsTypeCode = showsTypeCode
        self.fact = fact
        self.badge = badge
        self.disabled = disabled
        self.allowsOpenRecord = allowsOpenRecord
        self.onSelect = onSelect
    }

    @Environment(AppModel.self) private var appModel

    /// A reference offered without a name is named from `ReferenceTitleStore`.
    private var shown: RecordReference { reference.resolved(in: appModel) }

    private var title: String { shown.title ?? EntityCatalog[reference.entity].linkedRecordLabel }

    package var body: some View {
        Button(action: onSelect) {
            HStack(spacing: CubbyTokens.Space.xs) {
                EntityIdentityMark(ref: shown, size: 16)
                if showsTypeCode, let code = EntityCatalog[reference.entity].shortcodePrefix {
                    Text(code)
                        .font(.caption2.monospaced())
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                        .accessibilityHidden(true)
                }
                Text(title)
                    .font(.subheadline.weight(selected ? .semibold : .regular))
                    .lineLimit(1)
                    .truncationMode(.tail)
                if let fact, !fact.isEmpty {
                    Text(fact)
                        .font(.caption)
                        .monospacedDigit()
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
                if let badge, !badge.isEmpty {
                    Text(badge)
                        .font(.caption2)
                        .foregroundStyle(selected ? ink : CubbyTokens.graphiteSecondary)
                }
            }
            .foregroundStyle(ink)
            .chipChrome(selected: selected)
            .frame(minHeight: CubbyTokens.hitTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .opacity(disabled ? 0.5 : 1)
        .contextMenu {
            Section(title) {
                if allowsOpenRecord && reference.opens {
                    Button(
                        "Open \(EntityCatalog[reference.entity].singular)",
                        systemImage: CubbyIcon.open.systemName
                    ) {
                        appModel.navigator.push(reference.route)
                    }
                }
            }
        }
        .accessibilityLabel([title, fact, badge].compactMap { $0 }.joined(separator: ", "))
        .accessibilityAddTraits(selected ? .isSelected : [])
        .help(title)
        .task(id: reference) { if allowsOpenRecord { reference.requestTitle(in: appModel) } }
    }

    private var ink: Color { CubbyTokens.interaction }
}
