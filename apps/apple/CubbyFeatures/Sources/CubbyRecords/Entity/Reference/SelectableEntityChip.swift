import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// One record offered as a choice, drawn as web's `SelectableEntityChip`: the record's mark and
/// name in a chip that shows whether it is the chosen one. Selected reads as an interaction-tinted
/// fill and border with the `isSelected` trait; unselected is a quiet outlined chip. The tap only
/// chooses — opening the record is its context menu, so choosing never navigates away.
struct SelectableEntityChip: View {
    let reference: RecordReference
    let selected: Bool
    /// The type prefix ("RCP", "ING") for option groups that mix entity kinds.
    var showsTypeCode = false
    /// A trailing quantity or value ("2 tsp").
    var fact: String? = nil
    /// A trailing tag ("default").
    var badge: String? = nil
    var disabled = false
    let onSelect: () -> Void

    @Environment(AppModel.self) private var appModel

    private var title: String { reference.title ?? EntityCatalog[reference.entity].linkedRecordLabel }

    var body: some View {
        Button(action: onSelect) {
            HStack(spacing: 4) {
                RecordMark(ref: reference, size: 16)
                if showsTypeCode, let code = EntityCatalog[reference.entity].shortcodePrefix {
                    Text(code)
                        .font(.caption2.monospaced())
                        .foregroundStyle(selected ? ink.opacity(0.75) : FieldGuideTokens.graphiteSecondary)
                        .accessibilityHidden(true)
                }
                Text(title)
                    .font(.subheadline.weight(selected ? .medium : .regular))
                    .lineLimit(1)
                    .truncationMode(.tail)
                if let fact, !fact.isEmpty {
                    Text(fact)
                        .font(.caption)
                        .monospacedDigit()
                        .foregroundStyle(FieldGuideTokens.graphiteSecondary)
                }
                if let badge, !badge.isEmpty {
                    Text(badge)
                        .font(.caption2)
                        .foregroundStyle(selected ? ink : FieldGuideTokens.graphiteSecondary)
                }
            }
            .foregroundStyle(selected ? ink : FieldGuideTokens.graphite)
            .padding(.leading, 4)
            .padding(.trailing, 8)
            .padding(.vertical, 3)
            .frame(minHeight: FieldGuideTokens.hitTarget)
            .background(
                RoundedRectangle(cornerRadius: FieldGuideTokens.radiusChip)
                    .fill(selected ? ink.opacity(0.12) : Color.clear)
                    .padding(.vertical, chipInset)
            )
            .overlay(
                RoundedRectangle(cornerRadius: FieldGuideTokens.radiusChip)
                    .strokeBorder(
                        selected ? ink.opacity(0.5) : FieldGuideTokens.hairline,
                        lineWidth: FieldGuideTokens.hairlineWidth
                    )
                    .padding(.vertical, chipInset)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .opacity(disabled ? 0.5 : 1)
        .contextMenu {
            if reference.opens {
                Button("Open \(EntityCatalog[reference.entity].singular)", systemImage: "arrow.up.right") {
                    appModel.navigator.push(reference.route)
                }
            }
        }
        .accessibilityLabel([title, fact, badge].compactMap { $0 }.joined(separator: ", "))
        .accessibilityAddTraits(selected ? .isSelected : [])
        .help(title)
    }

    private var ink: Color { FieldGuideTokens.interaction }

    /// The drawn chip stays compact inside the 44pt phone target.
    private var chipInset: CGFloat {
        #if os(iOS)
            8
        #else
            0
        #endif
    }
}
